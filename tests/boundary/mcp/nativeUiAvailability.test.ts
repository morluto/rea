import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import {
  createAnalysisExecution,
  type CapabilityDescriptor,
  type AnalysisProvider,
} from "../../../src/ports/AnalysisProvider.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../../../src/domain/analysisErrorCore.js";
import {
  buildInterfaceBuilderAnalysis,
  interfaceBuilderLimitsSchema,
} from "../../../src/domain/apple/interfaceBuilderGraph.js";
import { inspectNativeDispatchMetadata } from "../../../src/domain/native/objcSwiftMetadata.js";
import { nativeInvestigationTraceSchema } from "../../../src/domain/native/nativeInvestigationGraph.js";
import { thinMach } from "../../../src/domain/binaryTarget.fixture.js";
import { err, ok } from "../../../src/domain/result.js";
import { expandToolAvailability } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import {
  noProviderEffects,
  createFixtureProviderIdentity,
} from "../../fixtures/analysisExecution.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createSessionMcpHarness, readInventory } from "./sessionMcpHarness.js";

const writeEligibleAppBundle = async (root: string): Promise<string> => {
  const app = join(root, "Eligible.app");
  const contents = join(app, "Contents");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await writeFile(
    join(contents, "MacOS", "Fixture"),
    thinMach(0xfeedfacf, 0x0100000c),
  );
  await writeFile(
    join(contents, "Info.plist"),
    "<plist><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>",
  );
  return app;
};

const identity = createFixtureProviderIdentity();
const controllerName = "BuildViewController";
const selector = "buildTapped:";
const handlerAddress = "0x1000";
const calleeAddress = "0x2000";
const handlerNode = `native:function:${handlerAddress}`;
const calleeNode = `native:function:${calleeAddress}`;
const dispatchMetadata = inspectNativeDispatchMetadata(
  [{ address: handlerAddress, name: `-[${controllerName} ${selector}]` }],
  1,
);
const symbolInventory = [
  { address: handlerAddress, value: `-[${controllerName} ${selector}]` },
];
const interfaceBuilderFor = (targetSha256: string) =>
  buildInterfaceBuilderAnalysis({
    targetSha256,
    toolVersion: "fixture",
    documents: [
      {
        relativePath: "Main.storyboardc/scene.nib/objects.nib",
        archiveSha256: "b".repeat(64),
        documentKind: "storyboard_scene",
        raw: {
          "com.apple.ibtool.document.objects": {
            controller: { customClass: controllerName },
            button: { class: "UIButton", title: "Build" },
          },
          "com.apple.ibtool.document.connections": {
            button: [
              { type: "action", label: selector, destinationId: "controller" },
            ],
          },
        },
      },
    ],
    limits: interfaceBuilderLimitsSchema.parse({}),
  });

const typedCallReferences = (atHandler: boolean) => ({
  reference_kinds_available: true,
  references: atHandler
    ? [
        {
          source_address: "0x1008",
          target_address: calleeAddress,
          target_procedure: { address: calleeAddress },
          kind: {
            available: true,
            provenance: "fixture typed reference",
            type: "call",
            flow: true,
            call: true,
            jump: false,
            data: false,
            read: false,
            write: false,
            indirect: false,
            computed: false,
            conditional: false,
            terminal: false,
            primary: true,
            operand_index: 0,
            external: false,
          },
        },
      ]
    : [],
  unresolved_calls: [],
});

type Operation = CapabilityDescriptor["operation"];

const provider = (
  offered: readonly Operation[],
  calls: Operation[],
  options: {
    readonly unsupported?: Operation;
    readonly failure?: {
      readonly operation: Operation;
      readonly error: AnalysisError;
    };
  },
): AnalysisProvider => ({
  identity: () => identity,
  capabilities: () => [
    ...offered.map((operation) => ({
      provider: identity,
      operation,
      effects: noProviderEffects(),
      limitations: [],
      available: true as const,
      reason: null,
    })),
    ...(options.unsupported === undefined
      ? []
      : [
          {
            provider: identity,
            operation: options.unsupported,
            effects: noProviderEffects(),
            limitations: [],
            available: false as const,
            availabilityCode: "unsupported_host" as const,
            reason: "Unavailable in this fixture.",
          },
        ]),
  ],
  createClient: (target, profile) => ({
    execute: async (operation, { procedure }) => {
      if (operation === "health")
        return ok(createAnalysisExecution(null, identity));
      calls.push(operation);
      if (options.failure?.operation === operation)
        return err(options.failure.error);
      const atHandler = procedure === handlerAddress;
      const results: Partial<Record<Operation, unknown>> = {
        decode_interface_builder: interfaceBuilderFor(target.sha256),
        inspect_native_dispatch_metadata: {
          target_sha256: target.sha256,
          provider: identity,
          analysis_profile_digest: profile?.digest ?? null,
          result: dispatchMetadata,
        },
        list_names: symbolInventory,
        procedure_address: handlerAddress,
        procedure_callees: atHandler ? [calleeAddress] : [],
        procedure_references: typedCallReferences(atHandler),
      };
      if (!(operation in results))
        throw new Error(`Unexpected provider operation: ${operation}`);
      return ok(
        createAnalysisExecution(results[operation], identity, {
          subject: target,
          ...(profile === undefined ? {} : { analysisProfile: profile }),
        }),
      );
    },
    close: async () => ok(null),
  }),
});

const connect = async (
  offered: readonly Operation[],
  options: Parameters<typeof provider>[2] = {},
) => {
  const directory = await createTestTempDirectory("rea-native-ui-");
  const calls: Operation[] = [];
  const resources: Array<{ close(): Promise<unknown> }> = [];
  onTestFinished(async () => {
    await Promise.all(resources.map((resource) => resource.close()));
  });
  const { mcp } = await createSessionMcpHarness(
    directory,
    () => provider(offered, calls, options),
    resources,
  );
  const call = (name: string, input: Record<string, unknown> = {}) =>
    mcp.callTool({ name, arguments: input });
  const succeed = async (name: string, input?: Record<string, unknown>) =>
    expect((await call(name, input)).isError).not.toBe(true);
  const availability = async () => {
    const { result } = await readInventory(mcp);
    const entry = expandToolAvailability(result.tool_availability).find(
      ({ name }) => name === "trace_native_ui_action",
    );
    if (entry === undefined) throw new Error("Expected UI trace availability");
    return entry;
  };
  return { directory, calls, call, succeed, availability };
};

const openAppBundle = async (...input: Parameters<typeof connect>) => {
  const harness = await connect(...input);
  const app = await writeEligibleAppBundle(harness.directory);
  await harness.succeed("open_binary", { path: app });
  return harness;
};

const traceSchema = z.object({
  normalized_result: nativeInvestigationTraceSchema,
});
const method = `-[${controllerName} ${selector}]`;
const mode = (name: string, missing?: readonly Operation[]) =>
  expect.objectContaining({
    name,
    ...(missing === undefined
      ? { available: true }
      : { available: false, missing_operations: missing }),
  });

it.each<{
  offered: readonly Operation[];
  mode: string;
  action: string;
  edge: Record<string, string>;
}>([
  {
    offered: ["decode_interface_builder", "inspect_native_dispatch_metadata"],
    mode: "authored_ui_dispatch",
    action: selector,
    edge: { relation: "objc_dispatch", to: handlerNode },
  },
  {
    offered: ["decode_interface_builder", "list_names"],
    mode: "authored_ui_dispatch",
    action: selector,
    edge: { relation: "objc_dispatch", to: handlerNode },
  },
  {
    offered: [
      "inspect_native_dispatch_metadata",
      "procedure_address",
      "procedure_references",
    ],
    mode: "native_seed_call_trace",
    action: method,
    edge: { relation: "direct_call", from: handlerNode, to: calleeNode },
  },
  {
    offered: [
      "inspect_native_dispatch_metadata",
      "procedure_address",
      "procedure_callees",
    ],
    mode: "native_seed_call_trace",
    action: method,
    edge: { relation: "provider_call", from: handlerNode, to: calleeNode },
  },
])("follows $edge.relation through $mode using $offered", async (route) => {
  const { calls, call, succeed, availability } = await openAppBundle(
    route.offered,
  );
  const entry = await availability();
  expect(entry).toMatchObject({
    available: true,
    reason: "available",
    modes: expect.arrayContaining([mode(route.mode)]),
  });
  expect(entry).not.toHaveProperty("default_mode_available");
  const result = await call("trace_native_ui_action", {
    action: route.action,
  });
  expect(result.isError).not.toBe(true);
  const trace = traceSchema.parse(result.structuredContent).normalized_result;
  expect(trace.target_sha256).toMatch(/^[a-f0-9]{64}$/u);
  if (route.mode === "native_seed_call_trace")
    expect(trace.start).toBe(handlerNode);
  expect(trace.edges).toContainEqual(expect.objectContaining(route.edge));
  expect(new Set(calls)).toEqual(new Set(route.offered));
  await succeed("close_binary");
});

it("reports a missing archive decoder and an empty trace from metadata alone", async () => {
  const { calls, call, succeed, availability } = await openAppBundle([
    "inspect_native_dispatch_metadata",
  ]);
  expect(await availability()).toMatchObject({
    available: false,
    reason: "provider_missing",
    modes: expect.arrayContaining([
      mode("authored_ui_dispatch", ["decode_interface_builder"]),
      expect.objectContaining({
        name: "native_seed_call_trace",
        available: false,
      }),
    ]),
  });
  const result = await call("trace_native_ui_action", {
    action: "missingAction:",
  });
  expect(result.isError).not.toBe(true);
  expect(
    traceSchema.parse(result.structuredContent).normalized_result,
  ).toMatchObject({
    edges: [],
    nodes: [],
    reason: "ui_action_or_object_not_found",
    coverage: expect.arrayContaining([
      expect.objectContaining({
        facet: "interface_builder_archives",
        status: "unsupported",
      }),
    ]),
  });
  expect(calls).toEqual(["inspect_native_dispatch_metadata"]);
  await succeed("close_binary");
});

it("refuses an authored action when no source names its handler", async () => {
  const { calls, call, succeed, availability } = await openAppBundle([
    "decode_interface_builder",
  ]);
  expect(await availability()).toMatchObject({
    available: false,
    reason: "provider_missing",
    modes: expect.arrayContaining([
      mode("authored_ui_dispatch", [
        "inspect_native_dispatch_metadata",
        "list_names",
      ]),
      expect.objectContaining({
        name: "native_seed_call_trace",
        available: false,
      }),
    ]),
  });
  const result = await call("trace_native_ui_action", { action: selector });
  expect(parseMcpToolError(result).error.code).toBe("capability_unavailable");
  expect(calls).toEqual(["decode_interface_builder"]);
  await succeed("close_binary");
});

it("traces a native seed without calls when the host cannot list them", async () => {
  const { calls, call, succeed, availability } = await openAppBundle(
    ["inspect_native_dispatch_metadata", "procedure_address"],
    { unsupported: "procedure_references" },
  );
  expect(await availability()).toMatchObject({
    available: false,
    reason: "unsupported_host",
    modes: expect.arrayContaining([
      expect.objectContaining({
        name: "authored_ui_dispatch",
        available: false,
      }),
      mode("native_seed_call_trace", [
        "procedure_references",
        "procedure_callees",
      ]),
    ]),
  });
  const result = await call("trace_native_ui_action", { action: method });
  expect(result.isError).not.toBe(true);
  expect(calls).toContain("procedure_address");
  expect(calls).not.toContain("procedure_references");
  await succeed("close_binary");
});

it.each([
  {
    operation: "inspect_native_dispatch_metadata",
    error: new AnalysisOutputError(
      "inspect_native_dispatch_metadata",
      "fixture failure",
    ),
    code: "unreadable_output",
  },
  {
    operation: "decode_interface_builder",
    error: new AnalysisCancelledError("decode_interface_builder"),
    code: "cancelled",
  },
] as const)(
  "reports a failed $operation without trying the symbol inventory",
  async ({ code, ...failure }) => {
    const { calls, call, succeed, availability } = await openAppBundle(
      [
        "decode_interface_builder",
        "inspect_native_dispatch_metadata",
        "list_names",
      ],
      { failure },
    );
    expect(await availability()).toMatchObject({ available: true });
    const result = await call("trace_native_ui_action", { action: selector });
    expect(result.isError).toBe(true);
    expect(parseMcpToolError(result).error.code).toBe(code);
    expect(calls).toContain(failure.operation);
    expect(calls).not.toContain("list_names");
    await succeed("close_binary");
  },
);

it("requires a bundle target before querying the provider", async () => {
  const { directory, calls, succeed, availability } = await connect([
    "decode_interface_builder",
    "inspect_native_dispatch_metadata",
  ]);
  expect(await availability()).toMatchObject({
    available: false,
    reason: "target_required",
  });
  const executable = join(directory, "Standalone");
  await writeFile(executable, thinMach(0xfeedfacf, 0x0100000c));
  await succeed("open_binary", { path: executable });
  expect((await availability()).modes).toContainEqual(
    mode("authored_ui_dispatch", ["decode_interface_builder"]),
  );
  expect(calls).toEqual([]);
  await succeed("close_binary");
});
