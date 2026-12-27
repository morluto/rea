import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  phaseArrival,
  phaseGate,
} from "../../tests/support/lifecycleHarness.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisProtocolError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
  AnalysisTargetFailureError,
} from "../domain/analysisErrorCore.js";
import { elf } from "../domain/binaryTarget.fixture.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { functionDossierSchema } from "../domain/native/functionDossier.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { OwnedProviderProcessSpawnOptions } from "../process/ProviderProcess.js";
import type { BinaryNinjaHeadlessLauncher } from "./BinaryNinjaHeadlessBridgeProcess.js";
import type { AvailableBinaryNinjaHeadlessInstallation } from "./BinaryNinjaHeadlessInstallation.js";
import { BINARY_NINJA_HEADLESS_LIMITATIONS } from "./BinaryNinjaHeadlessProviderCapabilities.js";
import {
  BINARY_NINJA_BRIDGE_ENVIRONMENT,
  BinaryNinjaHeadlessSessionClient,
} from "./BinaryNinjaHeadlessSessionClient.js";

const fixturePath = fileURLToPath(
  new URL("../../tests/fixtures/fakeBinaryNinjaBridge.mjs", import.meta.url),
);
const bridgeScriptPath = "/rea/bridge/binaryninja/rea_binaryninja_bridge.py";

const installation: AvailableBinaryNinjaHeadlessInstallation = {
  status: "available",
  installDir: "/opt/binaryninja",
  installDirSource: "setting",
  apiDir: dirname(fixturePath),
  pythonPath: "/usr/bin/python3",
  pythonSource: "setting",
};

const children = new Set<ChildProcess>();
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
  children.clear();
});

const fixtureLauncher = (
  mode: string,
  observe?: (options: OwnedProviderProcessSpawnOptions) => void,
): BinaryNinjaHeadlessLauncher => {
  return async (options) => {
    observe?.(options);
    const child = spawn(
      process.execPath,
      [fixturePath, mode, ...options.arguments],
      {
        cwd: options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...options.hostEnvironment,
          ...options.env,
          REA_PROCESS_RUN_ID: options.runId,
        },
      },
    );
    children.add(child);
    await once(child, "spawn");
    const pid = child.pid ?? 0;
    const exited = once(child, "exit").then(() => undefined);
    return {
      process: child,
      ownership: {
        runId: options.runId,
        leaderPid: pid,
        processGroupId: pid,
        expectedParentPid: process.pid,
      },
      cleanup: async () => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        await exited;
        return { cleaned: true, signaled: true };
      },
    };
  };
};

const createTarget = async (): Promise<BinaryTarget> => {
  const root = await createTestTempDirectory("rea-binary-ninja-");
  const path = join(root, "target.elf");
  const bytes = elf(2, 1, 0x3e);
  await writeFile(path, bytes);
  return {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    kind: "executable",
    format: "elf",
    architecture: "x86_64",
    availableArchitectures: ["x86_64"],
  };
};

const createClient = (
  target: BinaryTarget,
  mode = "normal",
  options: {
    readonly launcher?: BinaryNinjaHeadlessLauncher;
    readonly startupTimeoutMs?: number;
    readonly maxReplyBytes?: number;
    readonly observe?: (options: OwnedProviderProcessSpawnOptions) => void;
  } = {},
) =>
  new BinaryNinjaHeadlessSessionClient({
    target,
    installation,
    bridgeScriptPath,
    startupTimeoutMs: options.startupTimeoutMs ?? 20_000,
    hostEnvironment: { PATH: process.env.PATH ?? "" },
    launcher: options.launcher ?? fixtureLauncher(mode, options.observe),
    maxReplyBytes: options.maxReplyBytes,
  });

const unwrap = <T, E extends Error>(
  result: { ok: true; value: T } | { ok: false; error: E },
): T => {
  if (!result.ok) throw result.error;
  return result.value;
};

const expectFailure = <E extends Error>(
  result: { ok: true; value: unknown } | { ok: false; error: Error },
  expected: new (...parameters: never[]) => E,
): E => {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected a failure");
  expect(result.error).toBeInstanceOf(expected);
  return result.error as E;
};

describe("Binary Ninja headless inventories", () => {
  it("starts the bridge under the isolated interpreter contract", async () => {
    const target = await createTarget();
    let launch: OwnedProviderProcessSpawnOptions | undefined;
    const client = createClient(target, "normal", {
      observe: (options) => (launch = options),
    });
    try {
      const health = unwrap(await client.execute("health", {}));
      expect(launch).toMatchObject({
        command: installation.pythonPath,
        arguments: [
          "-I",
          "-B",
          "-X",
          "utf8",
          "-u",
          bridgeScriptPath,
          "--api-from-cwd",
        ],
        cwd: installation.apiDir,
        env: BINARY_NINJA_BRIDGE_ENVIRONMENT,
        stdin: "pipe",
      });
      expect(health.result).toMatchObject({
        ready: true,
        engine: {
          core_version: "6.0.10905",
          raw_sha256: target.sha256,
          raw_length: 64,
          view_type: "ELF",
          user_plugins_disabled: true,
          repository_plugins_disabled: true,
          user_settings_disabled: true,
        },
        function_count: 2,
        string_count: 2,
      });
      const documents = unwrap(await client.execute("list_documents", {}));
      expect(documents.result).toEqual([target.path]);
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it.each([
    [{ pattern: "run" }, ["Run", "App::Run()", "_ZN3App3RunEv"]],
    [
      { pattern: "^_ZN", mode: "regex", case_sensitive: true },
      ["_ZN3App3RunEv"],
    ],
    [{ pattern: "main|::run", mode: "regex" }, ["App::Run()"]],
  ] as const)(
    "keeps the primary name and reports matched aliases for %o",
    async (query, aliases) => {
      const client = createClient(await createTarget(), "aliases");
      try {
        const match = unwrap(await client.execute("search_procedures", query));
        expect(match.result).toEqual([
          expect.objectContaining({
            address: "0x140001000",
            value: "main",
            matched_aliases: aliases,
          }),
        ]);
      } finally {
        expect(await client.close()).toMatchObject({ ok: true });
      }
    },
  );

  it("lists and searches procedures and strings with typed rows", async () => {
    const target = await createTarget();
    const client = createClient(target);
    try {
      const procedures = unwrap(await client.execute("list_procedures", {}));
      expect(procedures.result).toEqual([
        {
          address: "0x140001000",
          value: "main",
          symbol: {
            primary: true,
            dynamic: false,
            external: false,
            type: "FunctionSymbol",
            source: "user_defined",
          },
          procedure: { external: false, thunk: false, thunk_target: null },
        },
        {
          address: "0x140001100",
          value: "sub_140001100",
          symbol: {
            primary: true,
            dynamic: false,
            external: false,
            type: "FunctionSymbol",
            source: "default",
          },
          procedure: { external: false, thunk: false, thunk_target: null },
        },
      ]);
      expect(procedures.locations).toEqual([
        { kind: "artifact-path", path: target.path },
      ]);
      expect(procedures.cachePolicy).toBeUndefined();
      expect(procedures.rawResult).toMatchObject({
        engine: { core_version: "6.0.10905" },
      });
      const strings = unwrap(await client.execute("list_strings", {}));
      expect(strings.result).toEqual([
        {
          address: "0x14000a000",
          value: "hello",
          string: {
            encoding: "ascii",
            encoding_status: "observed",
            termination: "present_or_not_required",
            byte_length: 5,
          },
        },
        {
          address: "0x14000a010",
          value: "wörld",
          string: {
            encoding: "utf-16-le",
            encoding_status: "inferred",
            termination: "present_or_not_required",
            byte_length: 10,
          },
        },
      ]);
      const one = unwrap(
        await client.execute("list_strings", { address: "0x14000A010" }),
      );
      expect(one.result).toEqual([expect.objectContaining({ value: "wörld" })]);
      const regex = unwrap(
        await client.execute("search_strings", {
          pattern: "W.RLD",
          mode: "regex",
        }),
      );
      expect(regex.result).toEqual([
        expect.objectContaining({ value: "wörld" }),
      ]);
      const literal = unwrap(
        await client.execute("search_procedures", { pattern: "MAIN" }),
      );
      expect(literal.result).toEqual([
        expect.objectContaining({ value: "main" }),
      ]);
      expect(literal.result).not.toHaveProperty("[0].matched_aliases");
      expect(literal.limitations).toContainEqual(
        expect.stringMatching(/search.*short.*full.*raw/iu),
      );
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });
});

describe("Binary Ninja headless malformed function replies", () => {
  it.each([
    ["procedure_pseudo_code", "omit-pseudocode"],
    ["procedure_assembly", "omit-assembly"],
    ["read_function_instructions", "omit-assembly"],
    ["procedure_callees", "omit-callees"],
    ["procedure_callers", "omit-callers"],
    ["procedure_callees", "bad-function"],
    ["procedure_callees", "bad-symbol"],
    ["analyze_function", "dangling-owner"],
    ["analyze_function", "bad-function"],
    ["analyze_function", "omit-outgoing_references"],
    ["analyze_function", "omit-comments"],
    ["analyze_function", "no-string-source"],
  ] as const)(
    "rejects %s with %s instead of inventing Evidence",
    async (operation, mode) => {
      const client = createClient(await createTarget(), mode);
      try {
        expectFailure(
          await client.execute(operation, { procedure: "main" }),
          AnalysisOutputError,
        );
      } finally {
        expect(await client.close()).toMatchObject({ ok: true });
      }
    },
  );
  it("accepts an observed empty caller inventory", async () => {
    const client = createClient(await createTarget());
    try {
      expect(
        unwrap(await client.execute("procedure_callers", { procedure: "main" }))
          .result,
      ).toEqual([]);
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });
});

describe("Binary Ninja headless function observations", () => {
  it("serves selectors, text and raw instruction windows", async () => {
    const target = await createTarget();
    const client = createClient(target);
    try {
      const address = unwrap(
        await client.execute("procedure_address", { procedure: "main" }),
      );
      expect(address.result).toBe("0x140001000");
      expect(address.locations).toContainEqual({
        kind: "address",
        address: "0x140001000",
      });
      const pseudo = unwrap(
        await client.execute("procedure_pseudo_code", {
          procedure: "0x140001000",
        }),
      );
      expect(pseudo.result).toContain("return sub_140001100();");
      expect(pseudo.sessionLimitations).toEqual(address.sessionLimitations);
      expect(pseudo.sessionLimitations).toEqual(
        expect.arrayContaining([expect.stringContaining("license")]),
      );
      expect(pseudo.limitations).toEqual([
        ...(pseudo.sessionLimitations ?? []),
        expect.stringContaining("Pseudo C"),
      ]);
      const assembly = unwrap(
        await client.execute("procedure_assembly", { procedure: "main" }),
      );
      expect(assembly.result).toBe(
        "0x140001000: sub     rsp, 0x28\n0x140001004: call    sub_140001100",
      );
      const window = unwrap(
        await client.execute("read_function_instructions", {
          procedure: "main",
        }),
      );
      expect(window.result).toMatchObject({
        limitations: [expect.stringContaining("disassembly")],
        procedure: {
          address: "0x140001000",
          body: { available: true, non_contiguous: true, total_bytes: 80 },
        },
        instructions: [
          "0x140001000: sub     rsp, 0x28",
          "0x140001004: call    sub_140001100",
        ],
      });
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it("follows an import callee by address and name without inventing a function body", async () => {
    const target = await createTarget();
    const client = createClient(target);
    try {
      for (const procedure of ["0x14000a298", "Sleep"]) {
        const callers = unwrap(
          await client.execute("procedure_callers", { procedure }),
        );
        expect(callers.result).toEqual(["0x140001000"]);
        expect(callers.locations).toEqual([
          { kind: "artifact-path", path: target.path },
          { kind: "address", address: "0x14000a298" },
        ]);
        expect(callers.rawResult).toMatchObject({
          bridge: {
            target: { kind: "symbol", name: "Sleep", address: "0x14000a298" },
            callers: [{ sites: ["0x140001020"] }],
          },
        });
        expect(callers.relationshipCoverage).toMatchObject({
          status: "unknown",
          limited_directions: ["callers"],
          reason: expect.stringContaining("references"),
        });
      }
      expectFailure(
        await client.execute("procedure_assembly", { procedure: "Sleep" }),
        AnalysisInputError,
      );
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it("reports relationships with explicit coverage and a strict dossier", async () => {
    const target = await createTarget();
    const client = createClient(target);
    try {
      const callers = unwrap(
        await client.execute("procedure_callers", {
          procedure: "sub_140001100",
        }),
      );
      expect(callers.result).toEqual(["0x140001000"]);
      expect(callers.relationshipCoverage).toMatchObject({
        status: "unknown",
        limited_directions: ["callers"],
      });
      const callees = unwrap(
        await client.execute("procedure_callees", { procedure: "main" }),
      );
      expect(callees.result).toEqual(["0x140001100", "0x14000a298"]);
      expect(callees.relationshipCoverage).toMatchObject({
        status: "partial",
        limited_directions: ["callees"],
      });
      const dossier = unwrap(
        await client.execute("analyze_function", { procedure: "main" }),
      );
      const parsed = functionDossierSchema.parse(dossier.result);
      expect(parsed.procedure.signature).toBe("int32_t main()");
      expect(parsed.limitations).toContainEqual(
        expect.stringContaining("Pseudo C"),
      );
      for (const shared of BINARY_NINJA_HEADLESS_LIMITATIONS) {
        expect(dossier.limitations).toContain(shared);
        expect(parsed.limitations).not.toContain(shared);
      }
      for (const limitation of dossier.limitations)
        if (!BINARY_NINJA_HEADLESS_LIMITATIONS.includes(limitation))
          expect(parsed.limitations).toContain(limitation);
      expect(parsed.procedure.locals).toEqual([
        {
          description: "int32_t var_18",
          provenance: "binaryninja-function-variables",
          name: "var_18",
          stack_displacement: "-24",
        },
        {
          description: "int64_t rax",
          provenance: "binaryninja-function-variables",
          name: "rax",
        },
      ]);
      expect(
        parsed.callees.map(({ address, name, classification }) => [
          address,
          name,
          classification?.external,
        ]),
      ).toEqual([
        ["0x140001100", "sub_140001100", false],
        ["0x14000a298", "Sleep", true],
      ]);
      expect(parsed.unresolved_calls).toEqual([
        {
          address: "0x140001030",
          reason: "Binary Ninja resolved no target for this call site.",
        },
      ]);
      expect(parsed.outgoing_references).toHaveLength(2);
      expect(parsed.outgoing_references[1]?.kind).toMatchObject({
        available: false,
      });
      expect(parsed.referenced_strings).toEqual([
        expect.objectContaining({
          address: "0x14000a000",
          value: "hello",
          source_address: "0x140001010",
        }),
      ]);
      expect(parsed.referenced_names).toEqual([
        {
          address: "0x14000a298",
          value: "Sleep",
          source_address: "0x140001020",
        },
      ]);
      expect(parsed.comments).toEqual([
        { address: "0x140001000", kind: "comment", text: "entry" },
      ]);
      expect(dossier.relationshipCoverage).toMatchObject({
        status: "unknown",
        limited_directions: ["callers", "callees"],
      });
      if (dossier.relationshipCoverage?.status === "unknown")
        expect(parsed.limitations).toContain(
          dossier.relationshipCoverage.reason,
        );
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });
});

describe("Binary Ninja headless address observations", () => {
  it("resolves address references and containing procedures", async () => {
    const target = await createTarget();
    const client = createClient(target);
    try {
      const xrefs = unwrap(
        await client.execute("xrefs", { address: "0x000140001100" }),
      );
      expect(xrefs.locations).toEqual([
        { kind: "artifact-path", path: target.path },
        { kind: "address", address: "0x140001100" },
      ]);
      expect(xrefs.result).toEqual(["0x140001004", "0x14000c000"]);
      const inside = unwrap(
        await client.execute("resolve_containing_procedure", {
          address: "0x140001058",
        }),
      );
      expect(inside.result).toMatchObject({
        found: true,
        procedure: { address: "0x140001000" },
      });
      const gap = unwrap(
        await client.execute("resolve_containing_procedure", {
          address: "0x140001048",
        }),
      );
      expect(gap.result).toMatchObject({
        found: false,
        reason: "not_in_procedure",
      });
      const outside = unwrap(
        await client.execute("resolve_containing_procedure", {
          address: "0x10",
        }),
      );
      expect(outside.result).toMatchObject({
        found: false,
        reason: "outside_segments",
      });
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });
});

describe("Binary Ninja headless caller mistakes", () => {
  it("rejects addresses that would wrap in the native API before startup", async () => {
    const target = await createTarget();
    let launches = 0;
    const client = createClient(target, "normal", {
      observe: () => {
        launches += 1;
      },
    });
    try {
      for (const [operation, key, selector] of [
        ["xrefs", "address", "0x10000000000001000"],
        ["list_strings", "address", "0x10000000000000000"],
        ["resolve_containing_procedure", "address", "0x00010000000000000000"],
        ["procedure_address", "procedure", "0x10000000140001000"],
        ["procedure_callers", "procedure", "0X10000000140001000"],
        ["analyze_function", "procedure", "0x10000000000000000"],
      ] as const) {
        const error = expectFailure(
          await client.execute(operation, { [key]: selector }),
          AnalysisInputError,
        );
        expect(error.issues).toMatchObject([
          { path: [key], reason: "invalid_value" },
        ]);
      }
      expect(launches).toBe(0);
      const maximum = unwrap(
        await client.execute("xrefs", { address: "0x0000FFFFFFFFFFFFFFFF" }),
      );
      expect(maximum.locations).toContainEqual({
        kind: "address",
        address: "0xffffffffffffffff",
      });
      expect(launches).toBe(1);
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it("rejects unsupported operations and malformed input before startup", async () => {
    const target = await createTarget();
    const client = createClient(target);
    try {
      expectFailure(
        await client.execute("set_comment", { address: "0x1", comment: "x" }),
        AnalysisCapabilityUnavailableError,
      );
      expectFailure(
        await client.execute("procedure_address", { procedure: ["main"] }),
        AnalysisInputError,
      );
      expectFailure(
        await client.execute("xrefs", { address: ["0x1000"] }),
        AnalysisInputError,
      );
      const missing = expectFailure(
        await client.execute("xrefs", {}),
        AnalysisInputError,
      );
      expect(missing.issues).toEqual([
        {
          path: ["address"],
          reason: "missing_argument",
          message: expect.stringContaining("0x-prefixed"),
        },
      ]);
      expectFailure(
        await client.execute("list_procedures", { document: "other.exe" }),
        AnalysisInputError,
      );
      expectFailure(
        await client.execute("search_strings", { pattern: "(", mode: "regex" }),
        AnalysisInputError,
      );
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it("keeps unresolved caller selectors as input errors and provider selectors as faults", async () => {
    const target = await createTarget();
    const client = createClient(target);
    try {
      const unknown = expectFailure(
        await client.execute("procedure_pseudo_code", { procedure: "nope" }),
        AnalysisInputError,
      );
      expect(unknown.conformsToInputContract).toBe(true);
      expect(unknown.related?.operations).toEqual([
        "list_procedures",
        "search_procedures",
      ]);
      expect(unknown.issues[0]).toMatchObject({
        observed: { procedure: "nope" },
        path: ["procedure"],
        reason: "invalid_value",
        message: expect.stringContaining("nope"),
      });
      const ambiguous = expectFailure(
        await client.execute("procedure_callers", { procedure: "shared" }),
        AnalysisInputError,
      );
      expect(ambiguous.conformsToInputContract).toBe(true);
      expect(ambiguous.ambiguousSelector).toEqual({
        field: ["procedure"],
        candidates: ["0x140001000", "0x14000a298"],
      });
      for (const procedure of [
        "repeated",
        "invalid-candidate",
        "missing-procedure",
      ])
        expectFailure(
          await client.execute("procedure_callers", { procedure }),
          AnalysisProtocolError,
        );
      const providerSelector = await client.execute(
        "procedure_pseudo_code",
        { procedure: "nope" },
        { selectorOrigin: "provider" },
      );
      expect(providerSelector.ok).toBe(false);
      if (!providerSelector.ok)
        expect(providerSelector.error).not.toBeInstanceOf(AnalysisInputError);
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });
});

describe("Binary Ninja headless startup failures", () => {
  it.each(["health-closed", "health-path", "health-core"])(
    "retires the inconsistent interpreter after %s and opens a fresh view",
    async (mode) => {
      const target = await createTarget();
      let launches = 0;
      const client = createClient(target, mode, {
        launcher: (options) =>
          fixtureLauncher(launches++ === 0 ? mode : "normal")(options),
      });
      try {
        expectFailure(
          await client.execute("health", {}),
          AnalysisProtocolError,
        );
        const health = unwrap(await client.execute("health", {}));
        expect(health.result).toMatchObject({ ready: true, path: target.path });
        expect(launches).toBe(2);
      } finally {
        expect(await client.close()).toMatchObject({ ok: true });
      }
    },
  );

  it.each([
    ["ui-enabled", AnalysisProtocolError, "isolated headless"],
    ["repository-plugins", AnalysisProtocolError, "isolated headless"],
    ["wrong-api", AnalysisProtocolError, "different API directory"],
    ["wrong-path", AnalysisProtocolError, "identity"],
    ["wrong-digest", AnalysisProtocolError, "identity"],
    ["wrong-view", AnalysisProtocolError, "identity"],
    ["wrong-core", AnalysisProtocolError, "identity"],
    ["fatal", ProviderAdapterError, "could not be imported"],
    ["digest-mismatch", AnalysisArtifactChangedError, "do not match"],
    ["view-mismatch", AnalysisTargetFailureError, "Mapped"],
    ["crash-after-ready", ProviderAdapterError, "exited"],
    ["exit-during-open", ProviderAdapterError, "exited"],
  ] as const)(
    "attributes %s startup failures and allows a retry",
    async (mode, expected, text) => {
      const target = await createTarget();
      const client = createClient(target, mode);
      try {
        const outcome = await client.execute("list_procedures", {});
        expect(outcome.ok).toBe(false);
        if (outcome.ok) return;
        expect(outcome.error).toBeInstanceOf(expected);
        expect(
          outcome.error.message + (outcome.error.userMessage ?? ""),
        ).toContain(text);
        const again = await client.execute("list_procedures", {});
        expect(again.ok).toBe(false);
        if (!again.ok) expect(again.error).toBeInstanceOf(expected);
      } finally {
        expect(await client.close()).toMatchObject({ ok: true });
      }
    },
  );
});

const refusedCleanup = (firstMode: string) => {
  let refused = true;
  let launches = 0;
  const launcher: BinaryNinjaHeadlessLauncher = async (options) => {
    const spawned = await fixtureLauncher(
      launches++ === 0 ? firstMode : "normal",
    )(options);
    return {
      ...spawned,
      cleanup: async () => {
        const stopped = await spawned.cleanup!();
        return refused
          ? { cleaned: false, reason: "owned descendants unconfirmed" }
          : stopped;
      },
    };
  };
  return {
    launcher,
    allow: () => {
      refused = false;
    },
    get launches() {
      return launches;
    },
  };
};

describe("Binary Ninja headless cleanup retention", () => {
  it.each(["digest-mismatch", "invalid-line"])(
    "retains incomplete %s cleanup before admitting another interpreter",
    async (mode) => {
      const controlled = refusedCleanup(mode);
      const client = createClient(await createTarget(), "normal", controlled);
      try {
        const failed = expectFailure(
          await client.execute("procedure_address", { procedure: "main" }),
          ProviderAdapterError,
        );
        expect(failed.cleanupIncomplete).toBe(true);
        expect(failed.cleanupPrimary).toBeInstanceOf(
          mode === "digest-mismatch"
            ? AnalysisArtifactChangedError
            : ProviderAdapterError,
        );
        expect(failed.cleanupResources).toHaveLength(1);
        const blocked = expectFailure(
          await client.execute("list_procedures", {}),
          ProviderCleanupError,
        );
        expect(blocked.cleanupResources).toEqual(failed.cleanupResources);
        expect(controlled.launches).toBe(1);
        controlled.allow();
        expect(
          unwrap(await client.execute("list_procedures", {})).result,
        ).toHaveLength(2);
        expect(controlled.launches).toBe(2);
        expect(failed.cleanupIncomplete).toBe(false);
        expect(blocked.cleanupIncomplete).toBe(false);
      } finally {
        controlled.allow();
        await client.close();
      }
    },
  );

  it("waits for final cleanup when a failed operation is cancelled", async () => {
    const gate = phaseGate();
    const controller = new AbortController();
    const client = createClient(await createTarget(), "normal", {
      launcher: async (options) => {
        const spawned = await fixtureLauncher("invalid-line")(options);
        return {
          ...spawned,
          cleanup: async () => {
            await gate.hold();
            return spawned.cleanup!();
          },
        };
      },
    });
    const pending = client.execute(
      "procedure_address",
      { procedure: "main" },
      { signal: controller.signal },
    );
    try {
      await gate.reached(pending, "retiring a failed bridge");
      controller.abort();
      const closing = client.close();
      gate.release();
      const failure = expectFailure(await pending, ProviderAdapterError);
      expect(failure.diagnostics).toMatchObject({ bridge_stage: "protocol" });
      expect(failure.cleanupIncomplete).toBe(false);
      expect(await closing).toMatchObject({ ok: true });
    } finally {
      gate.release();
      await client.close();
    }
  });

  it("retries an incomplete close and releases the original failure", async () => {
    const controlled = refusedCleanup("normal");
    const client = createClient(await createTarget(), "normal", controlled);
    unwrap(await client.execute("list_procedures", {}));
    const first = client.close();
    expect(client.close()).toBe(first);
    const failure = expectFailure(await first, ProviderCleanupError);
    expect(failure.cleanupIncomplete).toBe(true);
    controlled.allow();
    expect(await client.close()).toMatchObject({ ok: true });
    expect(failure.cleanupIncomplete).toBe(false);
    expect(failure.cleanupResources).toEqual([]);
    expect(controlled.launches).toBe(1);
  });
});

const stallFirstBridge = (mode: string) => {
  const requested = phaseArrival();
  let launches = 0;
  const launcher: BinaryNinjaHeadlessLauncher = async (options) => {
    if (launches++ > 0) return fixtureLauncher("normal")(options);
    const spawned = await fixtureLauncher(mode)(options);
    spawned.process.stderr?.once("data", () => requested.arrive());
    return spawned;
  };
  return {
    requested,
    launcher,
    get launches() {
      return launches;
    },
  };
};

describe("Binary Ninja headless cancellation", () => {
  it("cancels a queued request without releasing another caller’s active turn", async () => {
    const gate = phaseGate();
    let launches = 0;
    const client = createClient(await createTarget(), "normal", {
      launcher: async (options) => {
        launches++;
        await gate.hold();
        return fixtureLauncher("normal")(options);
      },
    });
    const active = client.execute("list_procedures", {});
    try {
      await gate.reached(active, "active launch");
      const controller = new AbortController();
      const queued = client.execute(
        "list_strings",
        {},
        { signal: controller.signal },
      );
      controller.abort();
      await awaitAcknowledgement(queued, active, "queued cancellation", 1000);
      expectFailure(await queued, AnalysisCancelledError);
      const next = client.execute("list_procedures", {});
      gate.release();
      expect(unwrap(await active).result).toHaveLength(2);
      expect(unwrap(await next).result).toHaveLength(2);
      expect(launches).toBe(1);
    } finally {
      gate.release();
      await active;
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it("reclaims a late launch after cancellation without waiting for a handshake", async () => {
    const gate = phaseGate();
    const controller = new AbortController();
    const attempts: string[] = [];
    const client = createClient(await createTarget(), "normal", {
      launcher: async (options) => {
        const spawned = await fixtureLauncher("hang")(options);
        await gate.hold();
        return {
          ...spawned,
          requestStop: (signal) => {
            attempts.push(signal);
            return false;
          },
          cleanup: () => {
            attempts.push("verify");
            return spawned.cleanup!();
          },
        };
      },
    });
    const pending = client.execute(
      "list_procedures",
      {},
      { signal: controller.signal },
    );
    try {
      await gate.reached(pending, "late launch");
      const reason = new ProviderCleanupError("foreign", ["other-owner"], {});
      controller.abort(reason);
      gate.release();
      expect(expectFailure(await pending, AnalysisCancelledError).cause).toBe(
        reason,
      );
      expect(attempts).toEqual(["SIGTERM", "verify"]);
      for (const child of children)
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      gate.release();
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it.each(["cold", "warm", "cancel"])(
    "bounds the first health count and releases the interpreter (%s)",
    async (mode) => {
      const bridge = stallFirstBridge("hang-health");
      const controller = new AbortController();
      const client = createClient(await createTarget(), "normal", {
        startupTimeoutMs: 1000,
        launcher: bridge.launcher,
      });
      try {
        if (mode !== "cold") unwrap(await client.execute("list_documents", {}));
        const pending = client.execute(
          "health",
          {},
          {
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(4000),
            ]),
          },
        );
        await bridge.requested.reached(pending, "health count");
        if (mode === "cancel") {
          controller.abort();
          expectFailure(await pending, AnalysisCancelledError);
          expect(
            unwrap(await client.execute("health", {})).result,
          ).toMatchObject({
            ready: true,
            string_count: 2,
          });
          expect(bridge.launches).toBe(2);
        } else {
          const closing = client.close();
          const failure = expectFailure(await pending, AnalysisTimeoutError);
          expect(failure).toMatchObject({
            operation: "health",
            limit: {
              setting: "binary-ninja-headless.startup_timeout_ms",
              effective_value: 1000,
            },
          });
          expect(await closing).toMatchObject({ ok: true });
        }
      } finally {
        controller.abort();
        expect(await client.close()).toMatchObject({ ok: true });
      }
      for (const child of children)
        expect(child.exitCode ?? child.signalCode).not.toBeNull();
    },
  );

  it("times out startup under the configured deadline and names the setting", async () => {
    const target = await createTarget();
    const client = createClient(target, "hang", { startupTimeoutMs: 300 });
    try {
      const failure = expectFailure(
        await client.execute("list_procedures", {}),
        AnalysisTimeoutError,
      );
      expect(failure).toMatchObject({
        cause: { name: "TimeoutError" },
        limit: { setting: "binary-ninja-headless.startup_timeout_ms" },
      });
      expect(failure.remediationAction).toContain("update_analysis_settings");
      expect(failure.remediationAction).toContain(
        "REA_BINARY_NINJA_STARTUP_TIMEOUT_MS",
      );
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it.each(["hang", "hang-open", "hang-functions"])(
    "keeps a typed abort reason separate from bridge cleanup and recovers (%s)",
    async (mode) => {
      const bridge = stallFirstBridge(mode);
      const controller = new AbortController();
      const reason = new ProviderCleanupError("foreign", ["other-owner"], {});
      const client = createClient(await createTarget(), "normal", bridge);
      try {
        const pending = client.execute(
          "list_procedures",
          {},
          { signal: controller.signal },
        );
        await bridge.requested.reached(pending, mode);
        controller.abort(reason);
        const failure = expectFailure(await pending, AnalysisCancelledError);
        expect(failure.operation).toBe("list_procedures");
        expect(failure.cause).toBe(reason);
        expect(failure.cleanupIncomplete).toBe(false);
        expect(failure.cleanupResources).toEqual([]);
        for (const child of children)
          expect(child.exitCode ?? child.signalCode).not.toBeNull();
        const recovered = unwrap(await client.execute("list_procedures", {}));
        expect(recovered.result).toHaveLength(2);
        expect(bridge.launches).toBe(2);
      } finally {
        controller.abort();
        expect(await client.close()).toMatchObject({ ok: true });
      }
      expect(reason.cleanupIncomplete).toBe(true);
      expect(reason.cleanupResources).toEqual(["other-owner"]);
    },
  );
});

describe("Binary Ninja headless protocol and close", () => {
  it("checks encoded request bytes against the bridge handshake before writing", async () => {
    const client = createClient(await createTarget(), "small-request");
    try {
      const failure = expectFailure(
        await client.execute("procedure_address", {
          procedure: "é".repeat(300),
        }),
        AnalysisResourceConstraintError,
      );
      expect(failure).toMatchObject({
        resource: "transport",
        requestSent: false,
        recovery: {
          retryable: false,
          fixedAllowance: { limit: 256, unit: "bytes" },
        },
      });
      expect(
        unwrap(await client.execute("procedure_address", { procedure: "main" }))
          .result,
      ).toBe("0x140001000");
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it("fails a request whose bridge breaks the protocol and restarts afterwards", async () => {
    const target = await createTarget();
    const client = createClient(target, "invalid-line");
    try {
      expect(
        unwrap(await client.execute("list_procedures", {})).result,
      ).toHaveLength(2);
      const broken = expectFailure(
        await client.execute("procedure_address", { procedure: "main" }),
        ProviderAdapterError,
      );
      expect(broken.diagnostics).toMatchObject({ bridge_stage: "protocol" });
      expect(
        unwrap(await client.execute("list_procedures", {})).result,
      ).toHaveLength(2);
    } finally {
      expect(await client.close()).toMatchObject({ ok: true });
    }
  });

  it.each(["oversized", "producer-limit"])(
    "reports %s as a non-retryable reply limit",
    async (mode) => {
      const target = await createTarget();
      const client = createClient(target, mode, { maxReplyBytes: 1024 });
      try {
        expect(
          unwrap(await client.execute("list_documents", {})).result,
        ).toEqual([target.path]);
        const failure = expectFailure(
          await client.execute("procedure_address", { procedure: "main" }),
          AnalysisResourceConstraintError,
        );
        expect(failure).toMatchObject({
          resource: "transport",
          recovery: { retryable: false },
          limit: {
            setting: "binary-ninja-headless.max_reply_bytes",
            effective_value: 1024,
          },
          reportedLimits: { max_reply_bytes: 1024 },
        });
        expect(
          unwrap(await client.execute("list_procedures", {})).result,
        ).toHaveLength(2);
      } finally {
        expect(await client.close()).toMatchObject({ ok: true });
      }
    },
  );

  it("refuses work after close and keeps close idempotent", async () => {
    const target = await createTarget();
    const client = createClient(target);
    expect(unwrap(await client.execute("list_documents", {})).result).toEqual([
      target.path,
    ]);
    expect(await client.close()).toMatchObject({ ok: true });
    expect(await client.close()).toMatchObject({ ok: true });
    expectFailure(
      await client.execute("list_documents", {}),
      ProviderAdapterError,
    );
    for (const child of children)
      expect(child.exitCode ?? child.signalCode).not.toBeNull();
  });
});
