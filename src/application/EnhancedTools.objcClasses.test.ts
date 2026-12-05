import { enhancedInputSchemas } from "../contracts/enhancedInputs.js";
import type { z } from "zod";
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
    maxRecords: number;
    metadataFailure: AnalysisError;
    bindings: MachoImportBinding[];
    imageClasses: z.infer<typeof objcSwiftMetadataSchema>["objc_classes"];
    stringBudget: z.infer<typeof objcSwiftMetadataSchema>["coverage"][number];
    targetSelection: MachoTargetSelection | null;
    nameProfile: boolean;
  }> = {},
): AnalysisOperationPort => ({
  execute: async (operation: AnalysisOperation, parameters) => {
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
              : { analysisProfile: profile }),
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

    expect(parameters).toMatchObject({
      max_records: nativeOverrides.maxRecords ?? 20_000,
      objc_class_identities_only: true,
    });
    if (nativeOverrides.metadataFailure !== undefined)
      return err(nativeOverrides.metadataFailure);
    const result = objcSwiftMetadataSchema.parse({ db_save_result: null });
    if (nativeOverrides.imageClasses !== undefined) {
      result.objc_classes = nativeOverrides.imageClasses;
      result.coverage.push({
        facet: "objc_class_list",
        status: "complete",
        reason: null,
        examined: 1,
        decoded: 1,
      });
    }
    if (nativeOverrides.stringBudget !== undefined)
      result.coverage.push(nativeOverrides.stringBudget);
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
        provider,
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
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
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

it("checks file class-list coverage when names contain no owned class labels", async () => {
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
      class_list_coverage: { status: "unknown", reason: expect.any(String) },
      file_declared_classes: [],
    },
  });
  expect(execute).toHaveBeenCalledTimes(2);
  expect(execute.mock.calls[0]?.[0]).toBe("list_names");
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
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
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
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "$GOT" },
      }),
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
        objc_class_identities_only: true,
        objc_class_import_addresses: ["0x1000", "0x2000"],
        objc_class_import_addresses_complete: true,
      },
      {
        max_records: 20_000,
        objc_class_identities_only: true,
        objc_class_import_addresses: ["0x1000"],
        objc_class_import_addresses_complete: true,
      },
    ]);
  });

  it("keeps rows unjoined when the native observation has a different subject", async () => {
    const tools = new EnhancedTools(createPort({ sha256: "b".repeat(64) }));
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
        tools.executeValidated({
          name: "get_objc_classes",
          input: { pattern: "" },
        }),
      ).resolves.toMatchObject({
        ok: true,
        value: { count: 2, identity_coverage: { status: "unknown" } },
      });
    }
  });
});

describe("Objective-C class import coverage and failures", () => {
  it("marks identity coverage partial when the selected names inventory is limited", async () => {
    const tools = new EnhancedTools(
      createPort({ nameLimitations: ["provider capped the name inventory"] }),
    );
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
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
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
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
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "" },
      }),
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
    tools.executeValidated({
      name: "get_objc_classes",
      input: { pattern: "" },
    }),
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
      { name: "get_objc_classes", input: { pattern: "" } },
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
      { name: "get_objc_classes", input: { pattern: "" } },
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
      { name: "get_objc_classes", input: { pattern: "" } },
      failingController.signal,
    );
    expect(failed).toEqual({ ok: false, error: physicalFailure });
  });
});

it.each([true, false])(
  "lists every matching metadata class separately from provider coordinates only with artifact proof (%s)",
  async (matching) => {
    const tools = new EnhancedTools(
      createPort({
        names: [],
        nameProfile: false,
        ...(matching ? {} : { sha256: "b".repeat(64) }),
        imageClasses: objcSwiftMetadataSchema.parse({
          db_save_result: null,
          objc_classes: [
            {
              name: "_TtC7Fixture6Reader",
              super_class: null,
              is_meta_class: false,
              is_root_class: true,
              ivar_count: 0,
              instance_size: 8,
              location: { address: "0x100000200", file_offset: 512 },
              decode: { status: "decoded", reason: null },
            },
            {
              name: "_TtC7Fixture6Reader",
              super_class: null,
              is_meta_class: true,
              is_root_class: true,
              ivar_count: 0,
              instance_size: 8,
              location: { address: "0x100000280", file_offset: 640 },
              decode: { status: "decoded", reason: null },
            },
          ],
        }).objc_classes,
      }),
    );
    await expect(
      tools.executeValidated({
        name: "get_objc_classes",
        input: { pattern: "Reader" },
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        count: 0,
        classes: [],
        file_declared_classes: matching
          ? [
              {
                name: "_TtC7Fixture6Reader",
                file_declared_address: "0x100000200",
              },
            ]
          : [],
        class_list_coverage: { status: matching ? "complete" : "unknown" },
      },
    });
  },
);

it("forwards caller-selected byte and record allowances to the metadata reader", async () => {
  const port = createPort({ names: [], maxRecords: 128 });
  const execute = vi.fn(port.execute);
  await new EnhancedTools({ execute }).executeValidated({
    name: "get_objc_classes",
    input: { pattern: "", max_input_bytes: 402653184, max_records: 128 },
  });
  expect(execute.mock.calls[1]?.[0]).toBe("inspect_native_dispatch_metadata");
  expect(execute.mock.calls[1]?.[1]).toMatchObject({
    max_input_bytes: 402653184,
    max_records: 128,
  });
});

it("withholds joined FAT inventory without exact selection and preserves native input-limit recovery", async () => {
  const fakeFat = createPort({
    names: [],
    nameProfile: false,
    imageClasses: [],
    targetSelection: {
      ...selection,
      container: "fat",
      offset: 4096,
      container_table_sha256: "c".repeat(64),
    },
  });
  const fatTool = new EnhancedTools({
    execute: async (...args) => {
      const r = await fakeFat.execute(...args);
      if (!r.ok || !r.value.subject) return r;
      return ok({
        ...r.value,
        subject: { ...r.value.subject, format: "mach-o-universal" },
      });
    },
  });
  await expect(
    fatTool.executeValidated({
      name: "get_objc_classes",
      input: { pattern: "" },
    }),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      class_list_coverage: { status: "unknown" },
      file_declared_classes: [],
    },
  });
  const limited = new AnalysisResourceConstraintError(
    "inspect_native_dispatch_metadata",
    "memory",
    "Input too large",
    {
      input_bytes: 1,
      maximum_selectable_input_bytes: 4096,
      observed_input_bytes: 512,
    },
    {
      retryable: false,
      remediationAction: "Retry with max_input_bytes of at least 512.",
    },
  );
  const errorTool = new EnhancedTools(
    createPort({ names: [], metadataFailure: limited }),
  );
  const response = await errorTool.executeValidated({
    name: "get_objc_classes",
    input: { pattern: "" },
  });
  expect(response).toMatchObject({
    ok: true,
    value: {
      metadata_error: {
        details: {
          reported_limits: {
            input_bytes: 1,
            observed_input_bytes: 512,
            maximum_selectable_input_bytes: 4096,
          },
        },
      },
      class_list_coverage: { status: "unknown" },
    },
  });
  expect(JSON.stringify(response)).toContain(
    "Retry with max_input_bytes of at least 512",
  );
});

it("admits the public class-list record allowance from 1 through 20000", () => {
  const schema = enhancedInputSchemas.get_objc_classes;
  for (const max_records of [0, 20_001, 1.5])
    expect(schema.safeParse({ max_records }).success).toBe(false);
  for (const max_records of [1, 20_000])
    expect(schema.parse({ max_records }).max_records).toBe(max_records);
});

it("retains the string budget from the verified native class-list reader", async () => {
  const metadata_string_budget = {
    facet: "metadata_string_budget",
    status: "partial" as const,
    reason: "Configured read allowance exhausted",
    examined: 2,
    decoded: 1,
  };
  const tools = new EnhancedTools(
    createPort({ imageClasses: [], stringBudget: metadata_string_budget }),
  );
  await expect(
    tools.executeValidated({
      name: "get_objc_classes",
      input: { pattern: "" },
    }),
  ).resolves.toMatchObject({ ok: true, value: { metadata_string_budget } });
});
