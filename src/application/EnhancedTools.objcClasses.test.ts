import { describe, expect, it, vi } from "vitest";

import {
  createAnalysisExecution,
  type AnalysisOperation,
  type AnalysisOperationPort,
} from "../ports/AnalysisProvider.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { EnhancedTools } from "./EnhancedTools.js";
import {
  objcSwiftMetadataSchema,
  type MachoImportBinding,
} from "../domain/native/objcSwiftMetadata.js";
import { err, ok } from "../domain/result.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { createAnalysisProfile } from "../domain/analysisProfile.js";
import type { MachoTargetSelection } from "../domain/apple/machoTargetSelection.js";

const objcClassesRequest = (pattern: string) =>
  ({ name: "get_objc_classes", input: { pattern } }) as const;

const sha256 = "a".repeat(64);
const provider = { id: "native", name: "Native", version: "1" };
const namesProvider = { id: "hopper", name: "Hopper", version: "2" };
const selection = {
  kind: "macho-selected-image-v1" as const,
  container: "thin" as const,
  offset: 0,
  byte_length: 4096,
  cpu_type: 0x0100000c,
  cpu_subtype: 0x80000002,
  container_table_sha256: null,
};
const profile = createAnalysisProfile(namesProvider, {
  target_selection: selection,
});
const subject = {
  sha256,
  path: "/fixture",
  format: "mach-o" as const,
  architecture: "arm64" as const,
};

const classImport: MachoImportBinding = {
  requested_address: "0x1000",
  symbol: "_OBJC_CLASS_$_Document",
  binding_source: "chained",
  library_ordinal: 1,
  library: "/System/Library/Frameworks/AppKit.framework/AppKit",
  weak: false,
  addend: "0",
};

const createPort = (
  nativeOverrides: Partial<{
    sha256: string;
    names: Array<{ address: string; value: string }>;
    nameLimitations: string[];
    metadataFailure: AnalysisError;
    bindings: MachoImportBinding[];
    provider: { id: string; name: string; version: string | null };
    targetSelection: MachoTargetSelection | null;
    nameProfile: boolean;
    classes: Array<{ name: string; address: string; meta?: boolean }>;
    /** The names provider proves its program keeps the image's addresses. */
    imageDeclaredAddresses: boolean;
    classListCoverage: {
      status: "complete" | "partial";
      reason: string | null;
      examined: number;
      decoded: number;
    } | null;
    nameProfileProvider: { id: string; name: string; version: string };
    nameProfileSelection: MachoTargetSelection;
  }> = {},
): AnalysisOperationPort => ({
  execute: async (operation: AnalysisOperation) => {
    if (operation === "list_names")
      return ok(
        createAnalysisExecution(
          nativeOverrides.names ?? [
            { address: "0x1000", value: "OBJC_CLASS_$_Document$GOT" },
            { address: "0x1000", value: "OBJC_CLASS_$_Document" },
          ],
          namesProvider,
          {
            subject,
            limitations: nativeOverrides.nameLimitations ?? [],
            ...(nativeOverrides.nameProfile === false
              ? {}
              : {
                  analysisProfile:
                    nativeOverrides.nameProfileProvider === undefined
                      ? profile
                      : createAnalysisProfile(
                          nativeOverrides.nameProfileProvider,
                          {
                            target_selection:
                              nativeOverrides.nameProfileSelection ?? selection,
                          },
                        ),
                }),
            ...(nativeOverrides.imageDeclaredAddresses === false
              ? {}
              : { imageDeclaredAddresses: true as const }),
          },
        ),
      );
    if (operation !== "inspect_native_dispatch_metadata")
      return err(
        new AnalysisCapabilityUnavailableError(
          provider.id,
          operation,
          "Unavailable in fixture",
        ),
      );

    if (nativeOverrides.metadataFailure !== undefined)
      return err(nativeOverrides.metadataFailure);
    const result = objcSwiftMetadataSchema.parse({
      db_save_result: null,
      objc_classes: (nativeOverrides.classes ?? []).map((entry) => ({
        name: entry.name,
        super_class: null,
        is_meta_class: entry.meta ?? false,
        is_root_class: false,
        ivar_count: 0,
        instance_size: 16,
        location: { address: entry.address, file_offset: null },
        decode: { status: "decoded", reason: null },
        evidence: [
          {
            kind: "binary_metadata",
            description: "Objective-C class and class_ro_t records",
            location: { address: entry.address, file_offset: null },
            artifact_path: subject.path,
            artifact_sha256: sha256,
          },
        ],
      })),
    });
    if (nativeOverrides.classListCoverage !== null)
      result.coverage.push({
        facet: "objc_class_list",
        ...(nativeOverrides.classListCoverage ?? {
          status: "complete",
          reason: null,
          examined: result.objc_classes.length,
          decoded: result.objc_classes.filter(
            ({ is_meta_class }) => is_meta_class === false,
          ).length,
        }),
      });
    if (nativeOverrides.targetSelection !== null)
      result.target_selection = nativeOverrides.targetSelection ?? selection;
    result.objc_class_import_bindings = nativeOverrides.bindings ?? [
      classImport,
    ];
    result.objc_class_import_binding_coverage = {
      facet: "objc_class_import_bindings",
      status: "complete",
      reason: null,
      examined: 1,
      decoded: result.objc_class_import_bindings.length,
    };
    return ok(
      createAnalysisExecution(
        {
          target_sha256: nativeOverrides.sha256 ?? sha256,
          target_architecture: subject.architecture,
          provider,
          analysis_profile_digest: null,
          result,
        },
        nativeOverrides.provider ?? provider,
        {
          subject: {
            ...subject,
            ...(nativeOverrides.sha256 === undefined
              ? {}
              : { sha256: nativeOverrides.sha256 }),
          },
        },
      ),
    );
  },
});

it.each([
  ["list_names", "omitted"],
  ["list_names", "unbound"],
  ["inspect_native_dispatch_metadata", "omitted"],
  ["inspect_native_dispatch_metadata", "unbound"],
] as const)(
  "retains class candidates when %s subject is %s",
  async (operation, state) => {
    const port = createPort();
    const tools = new EnhancedTools({
      execute: async (...args) => {
        const result = await port.execute(...args);
        if (!result.ok || args[0] !== operation) return result;
        const value = { ...result.value };
        if (state === "omitted") delete value.subject;
        else value.subject = null;
        return ok(value);
      },
    });
    await expect(
      tools.executeValidated(objcClassesRequest("")),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 2,
        classes: [
          { address: "0x1000", name: "OBJC_CLASS_$_Document$GOT" },
          { address: "0x1000", name: "OBJC_CLASS_$_Document" },
        ],
        identity_coverage: { status: "unknown" },
      },
    });
  },
);

it("reports no applicable identity scan when names contain no owned class labels", async () => {
  const execute = vi.fn(
    createPort({
      names: [
        { address: "0x1000", value: "__objc_class_HuntRoot_class" },
        { address: "0x2000", value: "PTR__OBJC_CLASS_$_NSAlert_100028668" },
        { address: "0x3000", value: "s__OBJC_CLASS_$_NSAlert_10002ed0d" },
      ],
    }).execute,
  );
  const tools = new EnhancedTools({ execute });
  await expect(
    tools.executeValidated({
      name: "get_objc_classes",
      input: { pattern: "" },
    }),
  ).resolves.toEqual({
    ok: true,
    value: {
      count: 0,
      classes: [],
      identity_coverage: { status: "not_applicable", reason: null },
      class_list_coverage: {
        status: "complete",
        reason: null,
        examined: 0,
        decoded: 0,
      },
    },
  });
  expect(execute.mock.calls.map(([operation]) => operation)).toEqual([
    "list_names",
    "inspect_native_dispatch_metadata",
  ]);
});

describe("Objective-C classes decoded from binary metadata", () => {
  const swiftClass = "_TtC4Expo19ExpoModulesProvider";

  it("lists a Swift @objc class that no class label names", async () => {
    const tools = new EnhancedTools(
      createPort({
        names: [{ address: "0x3000", value: "_main" }],
        bindings: [],
        classes: [
          { name: swiftClass, address: "0x100008000" },
          { name: swiftClass, address: "0x100008028", meta: true },
          { name: "AppDelegate", address: "0x100008050" },
        ],
      }),
    );
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "ExpoModulesProvider" },
      }),
    ).resolves.toEqual({
      ok: true,
      value: {
        count: 1,
        classes: [{ address: "0x100008000", name: swiftClass }],
        identity_coverage: { status: "not_applicable", reason: null },
        class_list_coverage: {
          status: "complete",
          reason: null,
          examined: 3,
          decoded: 2,
        },
      },
    });
  });

  it("lists decoded classes when the names profile proves no slice selection", async () => {
    // Ghidra's analysis profile carries no Mach-O target selection, so import
    // identity stays unproven while the native image still names its classes.
    const tools = new EnhancedTools(
      createPort({
        names: [{ address: "0x3000", value: "_main" }],
        nameProfile: false,
        bindings: [],
        classes: [{ name: swiftClass, address: "0x100008000" }],
      }),
    );
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
    ).resolves.toEqual({
      ok: true,
      value: {
        count: 1,
        classes: [{ address: "0x100008000", name: swiftClass }],
        identity_coverage: { status: "not_applicable", reason: null },
        class_list_coverage: {
          status: "complete",
          reason: null,
          examined: 1,
          decoded: 1,
        },
      },
    });
  });

  it("keeps a decoded class whose label names another address space", async () => {
    const tools = new EnhancedTools(
      createPort({
        names: [{ address: "overlay:0x1000", value: "OBJC_CLASS_$_Document" }],
        bindings: [],
        classes: [{ name: "Document", address: "0x1000" }],
      }),
    );
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 2,
        classes: [
          { address: "overlay:0x1000", name: "OBJC_CLASS_$_Document" },
          { address: "0x1000", name: "Document" },
        ],
      },
    });
  });

  it("does not repeat a decoded class that a label already names", async () => {
    const tools = new EnhancedTools(
      createPort({
        names: [{ address: "0x00001000", value: "OBJC_CLASS_$_Document" }],
        bindings: [],
        classes: [
          { name: "Document", address: "0x1000" },
          { name: "Viewer", address: "0x2000" },
        ],
      }),
    );
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 2,
        classes: [
          { address: "0x00001000", name: "OBJC_CLASS_$_Document" },
          { address: "0x2000", name: "Viewer" },
        ],
      },
    });
  });

  it("does not call the metadata reader for a non-Mach-O target without labels", async () => {
    const port = createPort({ names: [{ address: "0x3000", value: "main" }] });
    const execute = vi.fn(
      async (
        ...call: Parameters<AnalysisOperationPort["execute"]>
      ): ReturnType<AnalysisOperationPort["execute"]> => {
        const result = await port.execute(...call);
        return result.ok && call[0] === "list_names"
          ? ok({ ...result.value, subject: { ...subject, format: "elf" } })
          : result;
      },
    );
    await expect(
      new EnhancedTools({ execute }).executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
    ).resolves.toMatchObject({ ok: true, value: { count: 0 } });
    expect(execute.mock.calls.map(([operation]) => operation)).toEqual([
      "list_names",
    ]);
  });
});

describe("Objective-C class addresses without a proven program mapping", () => {
  // A selected Ghidra project may be rebased from 0x100000000 to
  // 0x200000000; its digest, architecture and format still match, and its
  // profile commits no slice selection.
  const rebased = {
    names: [{ address: "0x100008000", value: "OBJC_CLASS_$_Other" }],
    imageDeclaredAddresses: false,
    nameProfile: false,
    bindings: [],
    classes: [
      { name: "Document", address: "0x100008000" },
      { name: "Viewer", address: "0x100008050" },
    ],
  };

  it("keeps decoded classes apart at file-declared addresses", async () => {
    const tools = new EnhancedTools(createPort(rebased));
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
    ).resolves.toEqual({
      ok: true,
      value: {
        count: 1,
        classes: [{ address: "0x100008000", name: "OBJC_CLASS_$_Other" }],
        identity_coverage: {
          status: "unknown",
          reason: expect.any(String),
        },
        class_list_coverage: {
          status: "complete",
          reason: null,
          examined: 2,
          decoded: 2,
        },
        file_declared_classes: [
          { name: "Document", file_declared_address: "0x100008000" },
          { name: "Viewer", file_declared_address: "0x100008050" },
        ],
      },
    });
  });

  // Two arm64 slices of one universal file share its digest and CPU family;
  // only their file ranges and raw subtypes tell them apart.
  const fat = {
    ...selection,
    container: "fat" as const,
    offset: 16384,
    container_table_sha256: "b".repeat(64),
  };
  const otherArm64 = { ...fat, offset: 32768, cpu_subtype: 0 };
  const admittedSlice = {
    kind: "universal-slice" as const,
    offset: fat.offset,
    size: fat.byte_length,
    cpu_type: fat.cpu_type,
    cpu_subtype: fat.cpu_subtype,
  };
  const universalTools = (
    overrides: Parameters<typeof createPort>[0],
    admitted: typeof admittedSlice = admittedSlice,
  ) => {
    const port = createPort({
      ...rebased,
      imageDeclaredAddresses: true,
      targetSelection: fat,
      ...overrides,
    });
    const universal = {
      ...subject,
      format: "mach-o-universal" as const,
      selection: admitted,
    };
    return new EnhancedTools({
      execute: async (...call) => {
        const result = await port.execute(...call);
        return result.ok ? ok({ ...result.value, subject: universal }) : result;
      },
    });
  };

  it("keeps the selected universal slice's classes apart without the names provider's slice selection", async () => {
    await expect(
      universalTools({}).executeValidated({
        name: "get_objc_classes",
        input: { pattern: "Viewer" },
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 0,
        classes: [],
        class_list_coverage: { status: "complete" },
        file_declared_classes: [
          { name: "Viewer", file_declared_address: "0x100008050" },
        ],
      },
    });
  });

  it.each([
    [
      "the reader read another arm64 slice of the file",
      { targetSelection: otherArm64 },
      admittedSlice,
    ],
    [
      "the selected slice has no declared CPU identity",
      {},
      { ...admittedSlice, cpu_type: null, cpu_subtype: null },
    ],
    [
      "the names provider committed another arm64 slice",
      {
        nameProfile: true,
        nameProfileProvider: namesProvider,
        nameProfileSelection: otherArm64,
      },
      admittedSlice,
    ],
  ] as const)(
    "leaves the class list unknown when %s",
    async (_case, overrides, admitted) => {
      const response = await universalTools(
        overrides,
        admitted as typeof admittedSlice,
      ).executeValidated({
        name: "get_objc_classes",
        input: { pattern: "Viewer" },
      });
      expect(response).toMatchObject({
        ok: true,
        value: {
          count: 0,
          classes: [],
          class_list_coverage: {
            status: "unknown",
            reason: expect.stringContaining("universal slice"),
          },
        },
      });
      expect(response.ok && response.value).not.toHaveProperty(
        "file_declared_classes",
      );
    },
  );
});

describe("Objective-C class-list discovery coverage", () => {
  it("keeps the reader's truncation beside a pattern that selects nothing", async () => {
    const tools = new EnhancedTools(
      createPort({
        names: [{ address: "0x3000", value: "_main" }],
        bindings: [],
        classes: [{ name: "AppDelegate", address: "0x100008000" }],
        classListCoverage: {
          status: "partial",
          reason: "max_records_reached",
          examined: 1,
          decoded: 1,
        },
      }),
    );
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "ExpoModulesProvider" },
      }),
    ).resolves.toEqual({
      ok: true,
      value: {
        count: 0,
        classes: [],
        identity_coverage: { status: "not_applicable", reason: null },
        class_list_coverage: {
          status: "partial",
          reason: "max_records_reached",
          examined: 1,
          decoded: 1,
        },
      },
    });
  });

  it("leaves class-list coverage unknown when the reader reports none", async () => {
    const tools = new EnhancedTools(
      createPort({
        names: [{ address: "0x3000", value: "_main" }],
        bindings: [],
        classListCoverage: null,
      }),
    );
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: { count: 0, class_list_coverage: { status: "unknown" } },
    });
  });
});

describe("Objective-C classes when the class-list read is refused", () => {
  const oversized = (cleanupIncomplete = false) =>
    new AnalysisResourceConstraintError(
      "inspect_native_dispatch_metadata",
      "memory",
      "Apple static metadata input (70000000 bytes) exceeds the default input budget of 67108864 bytes (64 MiB).",
      { input_bytes: 67_108_864 },
      {
        retryable: false,
        remediationAction:
          "Retry with max_input_bytes of at least 70000000, at most 1073741824 bytes (1 GiB); REA holds that many bytes in memory for the read.",
        ...(cleanupIncomplete
          ? { cleanup: { reason: "close failed", resources: ["target"] } }
          : {}),
      },
    );

  it("returns labels with an unread class list and its recovery", async () => {
    const tools = new EnhancedTools(
      createPort({
        names: [{ address: "0x2000", value: "OBJC_CLASS_$_Document" }],
        metadataFailure: oversized(),
      }),
    );
    const result = await tools.executeValidated({
      name: "get_objc_classes",
      input: { pattern: "" },
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        count: 1,
        classes: [{ address: "0x2000", name: "OBJC_CLASS_$_Document" }],
        identity_coverage: { status: "unknown" },
        class_list_coverage: {
          status: "unknown",
          failure: {
            code: "resource_constraint",
            remediation: {
              action: expect.stringContaining("max_input_bytes"),
            },
          },
        },
      },
    });
  });

  it("forwards the caller's input budget to the class-list read", async () => {
    const execute = vi.fn(
      createPort({ names: [{ address: "0x3000", value: "_main" }] }).execute,
    );
    await new EnhancedTools({ execute }).executeValidated({
      name: "get_objc_classes",
      input: { pattern: "", max_input_bytes: 70_000_000 },
    });
    expect(
      execute.mock.calls.flatMap(([operation, input]) =>
        operation === "inspect_native_dispatch_metadata" ? [input] : [],
      ),
    ).toEqual([
      {
        max_records: 20_000,
        objc_class_import_addresses: [],
        objc_class_import_addresses_complete: true,
        max_input_bytes: 70_000_000,
      },
    ]);
  });

  it("keeps cancellation and incomplete cleanup as failures", async () => {
    const cancelled = new AnalysisCancelledError(
      "inspect_native_dispatch_metadata",
      { cause: "caller" },
    );
    for (const failure of [cancelled, oversized(true)]) {
      const tools = new EnhancedTools(
        createPort({
          names: [{ address: "0x3000", value: "_main" }],
          metadataFailure: failure,
        }),
      );
      await expect(
        tools.executeValidated({
          name: "get_objc_classes",
          input: { pattern: "" },
        }),
      ).resolves.toEqual({ ok: false, error: failure });
    }
  });
});

describe("Objective-C class import identity composition", () => {
  it("joins only exact same-target bind slots and preserves literal filter selection", async () => {
    const execute = vi.fn(
      createPort({
        names: [
          { address: "0x1000", value: "OBJC_CLASS_$_Document$GOT" },
          { address: "0x1000", value: "OBJC_CLASS_$_Document" },
          { address: "0x2000", value: "OBJC_CLASS_$_Other" },
          { address: "0x3000", value: "PTR__OBJC_CLASS_$_Other$GOT" },
        ],
      }).execute,
    );
    const tools = new EnhancedTools({ execute });
    await expect(
      tools.executeValidated(objcClassesRequest("")),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 2,
        classes: [
          {
            address: "0x1000",
            name: "OBJC_CLASS_$_Document",
            binding_identity: {
              symbol: "_OBJC_CLASS_$_Document",
              slot_addresses: ["0x1000"],
            },
          },
          { address: "0x2000", name: "OBJC_CLASS_$_Other" },
        ],
        identity_coverage: { status: "complete", reason: null },
      },
    });
    await expect(
      tools.executeValidated(objcClassesRequest("$GOT")),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 1,
        classes: [
          {
            address: "0x1000",
            name: "OBJC_CLASS_$_Document$GOT",
            binding_identity: {
              symbol: "_OBJC_CLASS_$_Document",
              binding_source: "chained",
              library_ordinal: 1,
              library: "/System/Library/Frameworks/AppKit.framework/AppKit",
              weak: false,
              addend: "0",
              slot_addresses: ["0x1000"],
            },
          },
        ],
        identity_coverage: { status: "complete", reason: null },
      },
    });
    expect(
      execute.mock.calls.flatMap(([operation, input]) =>
        operation === "inspect_native_dispatch_metadata" ? [input] : [],
      ),
    ).toEqual([
      {
        max_records: 20_000,
        objc_class_import_addresses: ["0x1000", "0x2000"],
        objc_class_import_addresses_complete: true,
      },
      {
        max_records: 20_000,
        objc_class_import_addresses: ["0x1000"],
        objc_class_import_addresses_complete: true,
      },
    ]);
  });

  it("keeps rows unjoined when the native observation has a different subject", async () => {
    const tools = new EnhancedTools(createPort({ sha256: "b".repeat(64) }));
    await expect(
      tools.executeValidated(objcClassesRequest("")),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 2,
        classes: [
          { address: "0x1000", name: "OBJC_CLASS_$_Document$GOT" },
          { address: "0x1000", name: "OBJC_CLASS_$_Document" },
        ],
        identity_coverage: { status: "unknown" },
      },
    });
  });

  it("keeps identity unknown when exact selected-image evidence is missing or mismatched", async () => {
    const cases = [
      { nameProfile: false },
      { targetSelection: null },
      { targetSelection: { ...selection, cpu_type: 0x01000007 } },
      { targetSelection: { ...selection, cpu_subtype: 2 } },
      {
        targetSelection: {
          ...selection,
          container: "fat" as const,
          offset: 4096,
          container_table_sha256: "b".repeat(64),
        },
      },
    ];
    for (const overrides of cases) {
      const tools = new EnhancedTools(createPort(overrides));
      await expect(
        tools.executeValidated(objcClassesRequest("")),
      ).resolves.toMatchObject({
        ok: true,
        value: { count: 2, identity_coverage: { status: "unknown" } },
      });
    }
  });
});

describe("Objective-C class import coverage and failures", () => {
  const unprovenImage = {
    status: "unknown",
    reason:
      "Native class-list facts did not prove the artifact, architecture and selected image of the name inventory.",
  };
  const readImage = {
    status: "complete",
    reason: null,
    examined: 0,
    decoded: 0,
  };
  it.each([
    {
      label: "native name",
      overrides: { provider: { ...provider, name: "Other native producer" } },
      classListCoverage: unprovenImage,
    },
    {
      label: "native version",
      overrides: { provider: { ...provider, version: "2" } },
      classListCoverage: unprovenImage,
    },
    {
      label: "unknown native version",
      overrides: { provider: { ...provider, version: null } },
      classListCoverage: unprovenImage,
    },
    {
      label: "names profile name",
      overrides: {
        nameProfileProvider: { ...namesProvider, name: "Other names producer" },
      },
      classListCoverage: readImage,
    },
    {
      label: "names profile version",
      overrides: { nameProfileProvider: { ...namesProvider, version: "3" } },
      classListCoverage: readImage,
    },
  ])(
    "preserves candidates without bindings when $label differs",
    async ({ overrides, classListCoverage }) => {
      const tools = new EnhancedTools(createPort(overrides));
      await expect(
        tools.executeValidated(objcClassesRequest("")),
      ).resolves.toEqual({
        ok: true,
        value: {
          count: 2,
          classes: [
            { address: "0x1000", name: "OBJC_CLASS_$_Document$GOT" },
            { address: "0x1000", name: "OBJC_CLASS_$_Document" },
          ],
          identity_coverage: {
            status: "unknown",
            reason: expect.stringContaining("producer identity"),
          },
          class_list_coverage: classListCoverage,
        },
      });
    },
  );

  it("marks identity coverage partial when the selected names inventory is limited", async () => {
    const tools = new EnhancedTools(
      createPort({ nameLimitations: ["provider capped the name inventory"] }),
    );
    await expect(
      tools.executeValidated(objcClassesRequest("")),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 1,
        identity_coverage: {
          status: "partial",
          reason: "list_names: provider capped the name inventory",
        },
      },
    });
  });

  it("keeps names with unknown identity when binding inspection is unavailable", async () => {
    const tools = new EnhancedTools(
      createPort({
        names: [
          { address: "0x1000", value: "OBJC_CLASS_$_Document$GOT" },
          { address: "0x1000", value: "OBJC_CLASS_$_Document" },
          { address: "0x2000", value: "OBJC_CLASS_$_Document" },
          { address: "0x2000", value: "OBJC_CLASS_$_Document" },
        ],
        metadataFailure: new AnalysisCapabilityUnavailableError(
          provider.id,
          "inspect_native_dispatch_metadata",
          "No static Mach-O reader",
        ),
      }),
    );
    await expect(
      tools.executeValidated(objcClassesRequest("")),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 3,
        classes: [
          { address: "0x1000", name: "OBJC_CLASS_$_Document$GOT" },
          { address: "0x1000", name: "OBJC_CLASS_$_Document" },
          { address: "0x2000", name: "OBJC_CLASS_$_Document" },
        ],
        identity_coverage: {
          status: "unknown",
          reason: "No static Mach-O reader",
        },
      },
    });
  });

  it("preserves non-capability binding failures", async () => {
    const failure = new AnalysisOutputError(
      "inspect_native_dispatch_metadata",
      "fixture failed",
    );
    const tools = new EnhancedTools(createPort({ metadataFailure: failure }));
    await expect(
      tools.executeValidated(objcClassesRequest("")),
    ).resolves.toEqual({
      ok: false,
      error: failure,
    });
  });
});

it("preserves same-named rows with different exact import identities", async () => {
  const name = "OBJC_CLASS_$_Document";
  const bindings = [
    classImport,
    { ...classImport, requested_address: "0x2000", library: "/other/UI.dylib" },
    { ...classImport, requested_address: "0x3000", weak: true },
    { ...classImport, requested_address: "0x4000", addend: "1" },
    {
      ...classImport,
      requested_address: "0x5000",
      symbol: "_OBJC_CLASS_$_Other",
    },
  ];
  const rows = bindings.map(({ requested_address }) => ({
    address: requested_address,
    value: name,
  }));
  const tools = new EnhancedTools(
    createPort({
      names: [...rows, { address: "0x1000", value: name }],
      bindings,
    }),
  );

  await expect(
    tools.executeValidated(objcClassesRequest("")),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      count: 5,
      classes: bindings.map(({ requested_address, ...identity }) => ({
        address: requested_address,
        name,
        binding_identity: { ...identity, slot_addresses: [requested_address] },
      })),
      identity_coverage: { status: "complete", reason: null },
    },
  });
});

describe("EnhancedTools cancellation ownership", () => {
  it("preserves the caller reason at admission", async () => {
    const reason = { request: "cancel-before-observation" };
    const controller = new AbortController();
    controller.abort(reason);
    const execute = vi.fn(createPort().execute);
    const tools = new EnhancedTools({ execute });

    const result = await tools.executeValidated(
      objcClassesRequest(""),
      controller.signal,
    );

    if (result.ok) throw new Error("Pre-cancelled observation was accepted");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves a post-success caller reason without replacing provider failures", async () => {
    const reason = { request: "cancel-after-provider-success" };
    const controller = new AbortController();
    const successfulPort = createPort();
    const successTools = new EnhancedTools({
      execute: async (...args) => {
        const result = await successfulPort.execute(...args);
        if (args[0] === "list_names" && result.ok) controller.abort(reason);
        return result;
      },
    });

    const cancelled = await successTools.executeValidated(
      objcClassesRequest(""),
      controller.signal,
    );
    expect(cancelled.ok).toBe(false);
    if (cancelled.ok)
      throw new Error("Post-cancelled observation was accepted");
    expect(cancelled.error).toBeInstanceOf(AnalysisCancelledError);
    expect(cancelled.error.cause).toBe(reason);

    const physicalFailure = new AnalysisOutputError(
      "list_names",
      "fixture read failed",
    );
    const failingController = new AbortController();
    const failureTools = new EnhancedTools({
      execute: async (...args) => {
        if (args[0] === "list_names") {
          failingController.abort(reason);
          return err(physicalFailure);
        }
        return successfulPort.execute(...args);
      },
    });
    const failed = await failureTools.executeValidated(
      objcClassesRequest(""),
      failingController.signal,
    );
    expect(failed).toEqual({ ok: false, error: physicalFailure });
  });
});
