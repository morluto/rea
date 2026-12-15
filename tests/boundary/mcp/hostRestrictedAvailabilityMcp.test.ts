import { join } from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import { expandToolAvailability } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { sessionOutputSchemas } from "../../../src/contracts/toolOutputSchemaGroups.js";
import * as ownership from "../../../src/process/ProcessOwnershipObservation.js";
import * as workerMemory from "../../../src/process/JavaScriptWorkerMemoryLimit.js";
import { PackagedDarwinHelperError } from "../../../src/process/packagedDarwinHelper.js";
import { DarwinProcessOwnershipInspectionError } from "../../../src/process/DarwinProcessRunTokenReader.js";
import * as terminal from "../../../src/process/capture/ProcessCaptureCapability.js";
import * as windows from "../../../src/windows/WindowsNativeLoader.js";
import { ok } from "../../../src/domain/result.js";
import { createServer } from "../../../src/server/createServer.js";
import { windowsObservationAuthority } from "../../fixtures/windowsNativeObservation.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";

/** Each tool with the host its execution check admits. */
const HOST_RESTRICTED_TOOLS = [
  ["inspect_packet_capture", "linux"],
  ["inspect_packet_fields", "linux"],
  ["decode_signal_recording", "linux"],
  ["inspect_signal_decoders", "linux"],
  ["inspect_firmware_regions", "linux"],
  ["extract_firmware", "linux"],
  ["inspect_binary_layout", "linux-x64"],
  ["inspect_recorded_crash", "linux-x64"],
  ["recover_javascript_sources", "linux-x64"],
  ["inspect_evm_interface", "linux-x64"],
] as const;

const connect = async (
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  options: Parameters<typeof createServer>[1] = {},
): Promise<{
  readonly path: (name: string) => string;
  readonly availability: () => Promise<
    ReturnType<typeof expandToolAvailability>
  >;
  readonly call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  readonly close: () => Promise<void>;
}> => {
  const directory = await createTestTempDirectory("rea-host-restricted-mcp-");
  const path = (name: string) => join(directory, name);
  const session = createTestBinarySession(() => {
    throw new Error("binary analysis must not start during status discovery");
  });
  // Absolute paths configure every integration; discovery does not run them.
  const server = createServer(
    { kind: "session", session },
    {
      environment: {
        REA_TSHARK_COMMAND: path("tshark"),
        REA_SIGROK_COMMAND: path("sigrok-cli"),
        REA_BINWALK_COMMAND: path("binwalk"),
        REA_UNBLOB_COMMAND: path("unblob"),
        REA_PWNTOOLS_PYTHON: path("python3"),
        REA_WAKARU_COMMAND: path("wakaru"),
        REA_EVM_PRLIMIT_COMMAND: path("missing-prlimit"),
        REA_MCP_OUTPUT_SCHEMA_PROFILE: "off",
      },
      // Discovery and execution checks both read the server's selected host.
      host: { platform, architecture },
      ...options,
    },
  );
  const client = new Client(
    {
      name: "host-restricted-availability",
      version: "1",
    },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    const text = z
      .array(z.object({ type: z.string(), text: z.string().optional() }))
      .parse(response.content)
      .find((item) => item.type === "text")?.text;
    return z
      .record(z.string(), z.unknown())
      .parse(response.structuredContent ?? JSON.parse(text ?? "null"));
  };
  return {
    path,
    availability: async () =>
      expandToolAvailability(
        sessionOutputSchemas.binary_session.parse(
          await call("binary_session", {}),
        ).result.tool_availability,
      ),
    call,
    close: async () => {
      await Promise.allSettled([
        client.close(),
        server.close(),
        session.close(),
      ]);
    },
  };
};

it.each([
  ["darwin", "arm64"],
  ["linux", "arm64"],
  ["linux", "x64"],
] as const)(
  "reports host-restricted integrations on %s %s by host before configuration",
  async (platform, arch) => {
    const harness = await connect(platform, arch);
    try {
      const availability = await harness.availability();
      for (const [name, requirement] of HOST_RESTRICTED_TOOLS) {
        const supported =
          platform === "linux" && (requirement === "linux" || arch === "x64");
        const entry = availability.find((tool) => tool.name === name);
        if (!supported)
          expect(entry, name).toMatchObject({
            available: false,
            reason: "unsupported_host",
          });
        else if (name === "inspect_evm_interface")
          // The configured limiter is absent; the host itself is supported.
          expect(entry, name).toMatchObject({
            available: false,
            reason: "provider_missing",
          });
        else expect(entry, name).toMatchObject({ available: true });
      }
    } finally {
      await harness.close();
    }
  },
);

it.each([
  ["the observed host", "darwin", "arm64", {}],
  [
    "the caller",
    "linux",
    "x64",
    { hostUnsupported: { signalRecording: true } },
  ],
] as const)(
  "keeps a host restriction from %s under a configured availability policy",
  async (_source, platform, arch, restriction) => {
    const harness = await connect(platform, arch, {
      availabilityPolicy: () => ({
        processCaptureEnabled: true,
        signalRecordingEnabled: true,
        ...restriction,
      }),
    });
    try {
      expect(
        (await harness.availability()).find(
          (tool) => tool.name === "decode_signal_recording",
        ),
      ).toMatchObject({ available: false, reason: "unsupported_host" });
    } finally {
      await harness.close();
    }
  },
);

it("refuses execution on the hosts that discovery reports unsupported", async () => {
  const harness = await connect("darwin", "arm64");
  try {
    for (const [name, args] of [
      ["inspect_signal_decoders", {}],
      ["inspect_binary_layout", { path: harness.path("runtime.hex") }],
      [
        "inspect_evm_interface",
        { path: harness.path("runtime.hex"), encoding: "hex" },
      ],
    ] as const)
      expect(await harness.call(name, args), name).toMatchObject({
        error: { code: "capability_unavailable", retryable: false },
      });
  } finally {
    await harness.close();
  }
});

it("gates execution of the default providers by the server's selected host", async () => {
  // One of the two hosts differs from the runner's, so each provider refuses
  // differently under them only if composition forwards the selected host.
  const unsupported = await connect("darwin", "arm64");
  const supported = await connect("linux", "x64");
  try {
    for (const name of [
      "inspect_firmware_regions",
      "recover_javascript_sources",
      "inspect_packet_fields",
      "inspect_signal_decoders",
      "inspect_evm_interface",
    ] as const) {
      const args = (harness: typeof supported) =>
        name === "inspect_packet_fields" || name === "inspect_signal_decoders"
          ? {}
          : name === "recover_javascript_sources"
            ? {
                path: harness.path("input.js"),
                output_directory: harness.path("recovered"),
              }
            : name === "inspect_evm_interface"
              ? { path: harness.path("runtime.hex"), encoding: "hex" }
              : { path: harness.path("firmware.bin") };
      const refused = await unsupported.call(name, args(unsupported));
      expect(refused, name).toMatchObject({
        error: { code: "capability_unavailable", retryable: false },
      });
      const admitted = await supported.call(name, args(supported));
      expect(
        (admitted as { error?: { message?: unknown } }).error?.message,
        name,
      ).not.toBe((refused as { error: { message: unknown } }).error.message);
    }
  } finally {
    await Promise.all([unsupported.close(), supported.close()]);
  }
});

// Exclude independent Android and device probes that also inspect ownership.
const processOptions = {
  environment: {
    REA_MCP_TOOL_FAMILIES: "session,electron,artifact",
    REA_MCP_OUTPUT_SCHEMA_PROFILE: "off",
  },
};

it.each([
  ["win32", false, false],
  ["win32", false, true],
  ["freebsd", false, false],
  ["android", false, true],
  ["linux", true, false],
  ["darwin", true, true],
] as const)(
  "matches %s capture admission (allowed %s, custom policy %s)",
  async (platform, admitted, configured) => {
    const harness = await connect(platform, "x64", {
      ...processOptions,
      ...(configured
        ? { availabilityPolicy: () => ({ processCaptureEnabled: true }) }
        : {}),
    });
    const prepare = vi
      .spyOn(ownership, "prepareProcessOwnershipInspection")
      .mockResolvedValue();
    const spawn = vi.fn<typeof import("@lydell/node-pty").spawn>();
    const pty = vi
      .spyOn(terminal, "loadProcessCapturePty")
      .mockResolvedValue(ok({ spawn }));
    try {
      const inventory = await harness.availability();
      expect(
        inventory.find((tool) => tool.name === "compare_process_captures")
          ?.available,
      ).toBe(true);
      const entry = inventory.find(
        (tool) => tool.name === "capture_process_scenario",
      );
      expect(entry?.available).toBe(admitted);
      if (!admitted)
        expect(entry).toMatchObject({
          reason: "unsupported_host",
          remediation: expect.stringContaining("Linux"),
        });
      expect(pty).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(spawn).not.toHaveBeenCalled();
      const planned = await harness.call("capture_process_scenario", {
        executable: process.execPath,
        working_directory: harness.path("."),
        dry_run: true,
      });
      if (admitted) expect(planned).not.toHaveProperty("error");
      else
        expect(planned).toMatchObject({
          error: { code: "capability_unavailable" },
        });
    } finally {
      pty.mockRestore();
      prepare.mockRestore();
      await harness.close();
    }
  },
);

it.each([
  [
    "darwin",
    new DarwinProcessOwnershipInspectionError("Swift compiler missing"),
    "Swift",
  ],
  [
    "darwin",
    new PackagedDarwinHelperError(
      "rea-process-token-reader",
      new Error("missing execute permission"),
    ),
    "Reinstall REA",
  ],
  [
    "linux",
    new ownership.LinuxOwnedProcessPrerequisiteError(
      new Error("ps missing"),
      "ENOENT",
    ),
    "procps",
  ],
] as const)(
  "reports the $0 process prerequisite ($2) only for workflows that need it",
  async (platform, failure, repair) => {
    const harness = await connect(platform, "arm64", processOptions);
    const prepare = vi
      .spyOn(ownership, "prepareProcessOwnershipInspection")
      .mockRejectedValue(failure);
    const pty = vi.spyOn(terminal, "loadProcessCapturePty");
    try {
      const entries = await harness.availability();
      expect(prepare).toHaveBeenCalledExactlyOnceWith(
        expect.any(AbortSignal),
        "discovery",
      );
      for (const name of [
        "analyze_javascript_application",
        "capture_process_scenario",
      ])
        expect(entries.find((entry) => entry.name === name)).toMatchObject({
          available: false,
          reason: "provider_unavailable",
          remediation: expect.stringContaining(repair),
        });
      for (const name of ["inspect_artifact", "compare_process_captures"])
        expect(entries.find((entry) => entry.name === name)?.available).toBe(
          true,
        );
      expect(pty).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      pty.mockRestore();
      await harness.close();
    }
  },
);

it("reports a missing native PTY in discovery and live capture while allowing dry runs", async () => {
  const harness = await connect("linux", "x64", processOptions);
  const prepare = vi
    .spyOn(ownership.systemProcessOwnershipHost, "prepare")
    .mockResolvedValue();
  const processHost = ownership.systemProcessOwnershipHost;
  const baseline =
    processHost.captureBaseline === undefined
      ? undefined
      : vi.spyOn(processHost, "captureBaseline").mockResolvedValue([]);
  const load = terminal.loadProcessCapturePty;
  const pty = vi
    .spyOn(terminal, "loadProcessCapturePty")
    .mockImplementation(() =>
      load(async () => {
        throw Object.assign(new Error("native binary missing"), {
          code: "MODULE_NOT_FOUND",
        });
      }),
    );
  try {
    const entries = await harness.availability();
    expect(
      entries.find((entry) => entry.name === "capture_process_scenario"),
    ).toMatchObject({
      available: false,
      reason: "provider_unavailable",
      remediation: expect.stringContaining("optional dependencies"),
    });
    expect(
      entries.find((entry) => entry.name === "analyze_javascript_application")
        ?.available,
    ).toBe(true);
    expect(prepare).toHaveBeenCalledTimes(1);
    const arguments_ = {
      executable: process.execPath,
      arguments: ["-e", ""],
      working_directory: harness.path("."),
    };
    await expect(
      harness.call("capture_process_scenario", {
        ...arguments_,
        dry_run: true,
      }),
    ).resolves.not.toHaveProperty("error");
    expect(pty).toHaveBeenCalledTimes(1);
    await expect(
      harness.call("capture_process_scenario", arguments_),
    ).resolves.toMatchObject({
      error: {
        code: "capability_unavailable",
        remediation: {
          action: expect.stringContaining("optional dependencies"),
        },
        details: {
          diagnostics: {
            cleanup_report: {
              terminal_renderer: { state: "not_required", reason: null },
              owned_process_group: { state: "not_required", reason: null },
              temporary_root: { state: "cleaned", reason: null },
            },
          },
        },
      },
    });
    expect(pty).toHaveBeenCalledTimes(2);
  } finally {
    pty.mockRestore();
    baseline?.mockRestore();
    prepare.mockRestore();
    await harness.close();
  }
});

it("respects the native worker architecture on Windows even under a custom policy", async () => {
  const harness = await connect("win32", "arm64", {
    ...processOptions,
    availabilityPolicy: () => ({ processCaptureEnabled: true }),
  });
  try {
    const entries = await harness.availability();
    expect(
      entries.find((entry) => entry.name === "analyze_javascript_application"),
    ).toMatchObject({
      available: false,
      reason: "unsupported_host",
      remediation: expect.stringContaining("Windows x64"),
    });
    expect(
      entries.find((entry) => entry.name === "inspect_artifact")?.available,
    ).toBe(true);
  } finally {
    await harness.close();
  }
});

it.each([
  {
    runtime: "Node.js",
    protocolStdin: false,
    runtimeWriteTransient: true,
    jobMemoryLimit: false,
    remediation: "Windows x64",
  },
  {
    runtime: "Node.js",
    protocolStdin: true,
    runtimeWriteTransient: false,
    jobMemoryLimit: false,
    remediation: "exact source checkout",
  },
  {
    runtime: "Node.js",
    protocolStdin: true,
    runtimeWriteTransient: true,
    jobMemoryLimit: false,
    remediation: undefined,
  },
  {
    runtime: "Bun",
    protocolStdin: true,
    runtimeWriteTransient: true,
    jobMemoryLimit: false,
    remediation: "Windows x64",
  },
  {
    runtime: "Bun",
    protocolStdin: true,
    runtimeWriteTransient: true,
    jobMemoryLimit: true,
    remediation: undefined,
  },
] as const)(
  "checks Windows $runtime worker controls (stdin $protocolStdin, transient write $runtimeWriteTransient, memory limit $jobMemoryLimit)",
  async ({
    runtime,
    protocolStdin,
    runtimeWriteTransient,
    jobMemoryLimit,
    remediation,
  }) => {
    const harness = await connect("win32", "x64", processOptions);
    const authority = windowsObservationAuthority({
      ...(protocolStdin ? { protocolStdin: true } : {}),
      ...(runtimeWriteTransient ? { runtimeWriteTransient: true } : {}),
      ...(jobMemoryLimit ? { jobMemoryLimit: true } : {}),
    });
    const needsJobMemoryLimit =
      workerMemory.javaScriptWorkerNeedsJobMemoryLimit;
    const memory = vi
      .spyOn(workerMemory, "javaScriptWorkerNeedsJobMemoryLimit")
      .mockImplementation(() =>
        needsJobMemoryLimit({
          platform: "win32",
          versions:
            runtime === "Bun"
              ? { node: "24.22.1", bun: "1.4.2" }
              : { node: "24.22.1" },
        }),
      );
    const loader = vi
      .spyOn(windows, "systemWindowsNativeAuthority")
      .mockReturnValue({ available: true, authority });
    try {
      const entries = await harness.availability();
      const worker = entries.find(
        ({ name }) => name === "analyze_javascript_application",
      );
      expect(worker?.available).toBe(remediation === undefined);
      if (remediation !== undefined)
        expect(worker).toMatchObject({
          reason: "provider_unavailable",
          remediation: expect.stringContaining(remediation),
        });
      expect(authority.call).not.toHaveBeenCalled();
    } finally {
      loader.mockRestore();
      memory.mockRestore();
      await harness.close();
    }
  },
);

it("passes the selected Windows host unchanged to native discovery", async () => {
  const host = { platform: "win32", architecture: "x64" } as const;
  const harness = await connect("win32", "x64", { ...processOptions, host });
  const loader = vi
    .spyOn(windows, "systemWindowsNativeAuthority")
    .mockReturnValue({
      available: true,
      authority: windowsObservationAuthority({
        protocolStdin: true,
        runtimeWriteTransient: true,
        jobMemoryLimit: true,
      }),
    });
  try {
    await harness.availability();
    await harness.availability();
    expect(loader).toHaveBeenCalledTimes(2);
    for (const [selectedHost] of loader.mock.calls)
      expect(selectedHost).toBe(host);
  } finally {
    loader.mockRestore();
    await harness.close();
  }
});

it("reports a missing Windows x64 helper without claiming terminal capture", async () => {
  const harness = await connect("win32", "x64", processOptions);
  const loader = vi
    .spyOn(windows, "systemWindowsNativeAuthority")
    .mockReturnValue({
      available: false,
      failureStage: "artifact",
      reason: "fixture artifact missing",
    });
  try {
    const entries = await harness.availability();
    expect(
      entries.find(({ name }) => name === "analyze_javascript_application"),
    ).toMatchObject({
      available: false,
      reason: "provider_unavailable",
      remediation: expect.stringContaining("Windows x64"),
    });
    expect(
      entries.find(({ name }) => name === "capture_process_scenario")?.reason,
    ).toBe("unsupported_host");
  } finally {
    loader.mockRestore();
    await harness.close();
  }
});
