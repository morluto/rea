import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createSmallRizinTarget } from "../../fixtures/rizinSmallTarget.js";
import type { BinaryTarget } from "../../../src/domain/binaryTargetTypes.js";
import { RIZIN_ANALYSIS_OPERATIONS } from "../../../src/rizin/RizinAnalysisProviderMetadata.js";
import { RizinAnalysisProvider } from "../../../src/rizin/RizinAnalysisProvider.js";
import { rizinAnalysisCapabilities } from "../../../src/rizin/RizinAnalysisCapabilities.js";
import {
  parseRizinVersion,
  RIZIN_SESSION_FLOOR,
} from "../../../src/rizin/RizinDoctor.js";

const execFileAsync = promisify(execFile);
const compiler = await (async (): Promise<string | null> => {
  const candidates = [
    process.env.CC,
    process.env.REA_CC,
    ...(process.platform === "win32"
      ? [
          "clang",
          "gcc",
          "C:\\Program Files\\LLVM\\bin\\clang.exe",
          "C:\\msys64\\ucrt64\\bin\\gcc.exe",
        ]
      : [process.platform === "darwin" ? "/usr/bin/clang" : "cc"]),
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    try {
      await execFileAsync(candidate, ["--version"], { timeout: 5_000 });
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
})();
const probeIt = it.skipIf(process.platform === "win32" && compiler === null);

const probeRizin = async (): Promise<string | null> => {
  try {
    const command = process.env.REA_RIZIN_COMMAND ?? "rizin";
    const { stdout } = await execFileAsync(command, ["-v"], {
      timeout: 10_000,
    });
    const version = parseRizinVersion(stdout);
    if (version === null) return null;
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
    const floor = RIZIN_SESSION_FLOOR;
    if (
      major < floor.major ||
      (major === floor.major &&
        (minor < floor.minor || (minor === floor.minor && patch < floor.patch)))
    )
      return null;
    return version;
  } catch {
    return null;
  }
};

const version = await probeRizin();
const required = process.env.REA_REQUIRE_RIZIN !== undefined;
const compileC = async (
  prefix: string,
  sourceText: string,
  name: string,
  flags: readonly string[] = [],
): Promise<string> => {
  if (compiler === null)
    throw new Error("No C compiler available to build the probe target");
  const directory = await createTestTempDirectory(prefix);
  const source = join(directory, `${name}.c`);
  const binary = join(
    directory,
    process.platform === "win32" ? `${name}.exe` : name,
  );
  await writeFile(source, sourceText);
  await execFileAsync(compiler, [...flags, source, "-o", binary]);
  return binary;
};
const compileProbeTarget = async (): Promise<string> =>
  compileC(
    "rea-rizin-probe-",
    [
      "#include <stdio.h>",
      "__attribute__((noinline)) static int add(int a, int b) { return a + b; }",
      "__attribute__((noinline)) static int twice(int value) { return add(value, value); }",
      "int main(void) {",
      "  int (*operation)(int, int) = add;",
      "  int value = twice(21);",
      "  value = operation(value, 1);",
      '  if (value > 40) puts("large");',
      "  for (int index = 0; index < 2; index += 1) value += index;",
      "  switch (value & 3) { case 0: value += 3; break; case 1: value += 5; break; default: value += 7; break; }",
      '  printf("%d\\n", value);',
      "  return value;",
      "}",
      "",
    ].join("\n"),
    "probe",
    ["-O0", "-g"],
  );
const fakeRizinVersionExecutable = async (
  directory: string,
  marker: string,
  versions: readonly [string, string],
): Promise<string> => {
  if (process.platform !== "win32") {
    const executable = join(directory, "fake-rizin.mjs");
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
const version = existsSync(${JSON.stringify(marker)}) ? ${JSON.stringify(versions[1])} : ${JSON.stringify(versions[0])};
writeFileSync(${JSON.stringify(marker)}, "1");
process.stdout.write("rizin " + version + " @ fake\\n");
`,
    );
    await chmod(executable, 0o700);
    return executable;
  }
  const source = join(directory, "fake-rizin.c");
  const executable = join(directory, "fake-rizin.exe");
  await writeFile(
    source,
    [
      "#include <stdio.h>",
      "int main(void) {",
      `  const char *path = ${JSON.stringify(marker)};`,
      "  int exists = 0;",
      '  FILE *probe = fopen(path, "r");',
      "  if (probe != NULL) { exists = 1; fclose(probe); }",
      `  puts(exists ? "rizin ${versions[1]} @ fake" : "rizin ${versions[0]} @ fake");`,
      '  FILE *written = fopen(path, "w");',
      '  if (written != NULL) { fputs("1", written); fclose(written); }',
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  );
  if (compiler === null)
    throw new Error("No C compiler available to build fake rizin");
  await execFileAsync(compiler, [source, "-o", executable]);
  return executable;
};
const hostExecutableTarget = (
  path: string,
  sha256: string,
  architecture: "arm64" | "x86_64",
): BinaryTarget =>
  process.platform === "win32"
    ? {
        path,
        sha256,
        kind: "executable",
        format: "pe",
        executableRole: "application",
        managed: false,
        architecture,
        availableArchitectures: [architecture],
      }
    : {
        path,
        sha256,
        kind: "executable",
        format: process.platform === "darwin" ? "mach-o" : "elf",
        architecture,
        availableArchitectures: [architecture],
      };
const rawTarget = (
  path: string,
  sha256: string,
  architecture: "x86_64" | "arm64",
): BinaryTarget => ({
  path,
  sha256,
  kind: "executable",
  format: "raw-binary",
  architecture,
  availableArchitectures: [architecture],
  rawLoad: {
    baseAddress: "0x1000",
    entryPoint: "0x1000",
    entrySource: { kind: "caller" },
  },
});
const analyzedProcedure = async (
  client: ReturnType<RizinAnalysisProvider["createClient"]>,
): Promise<{ name: string; address: string }> => {
  const procedures = await client.execute("list_procedures", {});
  if (!procedures.ok) throw new Error(JSON.stringify(procedures.error));
  const rows = procedures.value.result as Array<{
    address: string;
    value: string;
    procedure?: { external?: boolean; thunk?: boolean };
  }>;
  const analyzed = rows.filter(
    (row) =>
      row.procedure?.external !== true &&
      row.procedure?.thunk !== true &&
      row.value !== "entry0",
  );
  const selected =
    analyzed.find((row) => /(?:^|[._])main$/u.test(row.value)) ??
    analyzed[0] ??
    rows.find((row) => row.procedure?.external !== true);
  if (selected === undefined)
    throw new Error("no analyzed procedure in target");
  return { name: selected.value, address: selected.address };
};
if (required && version === null)
  throw new Error("REA_REQUIRE_RIZIN is set but no usable rizin was found");

describe("rizin deep analysis provider metadata", () => {
  it("declares every supported operation and keeps unimplemented ones unavailable", () => {
    const provider = new RizinAnalysisProvider({
      REA_RIZIN_COMMAND: "/missing/rizin",
    });
    const capabilities = provider.capabilities();
    expect(capabilities.map(({ operation }) => operation)).toEqual([
      ...RIZIN_ANALYSIS_OPERATIONS,
    ]);
    expect(
      capabilities.find(
        ({ operation }) => operation === "procedure_pseudo_code",
      ),
    ).toMatchObject({
      available: false,
      limitations: expect.arrayContaining([
        expect.stringContaining("RzIL lifted intermediate representation"),
      ]),
    });
    expect(
      capabilities
        .find(({ operation }) => operation === "search_instructions")
        ?.limitations.join(" "),
    ).toContain("scalar criteria are not supported");
    expect(
      capabilities
        .find(({ operation }) => operation === "inspect_native_instruction")
        ?.limitations.join(" "),
    ).toContain("operand tokens");
  });

  it("declares procedure_pseudo_code available once the provider is available", () => {
    const capabilities = rizinAnalysisCapabilities({
      status: "available",
      code: null,
      reason: null,
      diagnostics: {},
    });
    expect(
      capabilities.find(
        ({ operation }) => operation === "procedure_pseudo_code",
      ),
    ).toMatchObject({
      available: true,
      reason: null,
      limitations: expect.arrayContaining([
        expect.stringContaining("RzIL lifted intermediate representation"),
      ]),
    });
  });

  probeIt(
    "refreshes the executable version for a new analysis profile",
    async () => {
      const directory = await createTestTempDirectory("rea-rizin-version-");
      const marker = join(directory, "probed");
      const executable = await fakeRizinVersionExecutable(directory, marker, [
        "0.9.1",
        "0.9.2",
      ]);
      const target = hostExecutableTarget(
        await createSmallRizinTarget(),
        "a".repeat(64),
        process.arch === "arm64" ? "arm64" : "x86_64",
      );
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });

      const first = await provider.resolveAnalysisProfile(target);
      const second = await provider.resolveAnalysisProfile(target);
      const concurrent = await Promise.all(
        Array.from({ length: 3 }, () =>
          provider.resolveAnalysisProfile(target),
        ),
      );

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (!first.ok || first.value.profile === null)
        throw new Error("first profile is missing");
      expect(first.value.profile.provider.version).toBe("0.9.1");
      if (!second.ok || second.value.profile === null)
        throw new Error("second profile is missing");
      expect(second.value.profile.provider.version).toBe("0.9.2");
      for (const result of concurrent) {
        expect(result.ok).toBe(true);
        if (!result.ok || result.value.profile === null)
          throw new Error("concurrent profile is missing");
        expect(result.value.profile.provider.version).toBe("0.9.2");
      }
    },
  );

  probeIt(
    "re-probes discovery availability after the executable is replaced",
    async () => {
      const directory = await createTestTempDirectory(
        "rea-rizin-availability-",
      );
      const marker = join(directory, "upgraded");
      const executable = await fakeRizinVersionExecutable(directory, marker, [
        "0.9.0",
        "0.9.1",
      ]);
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });

      const before = await provider.inspectAvailability();
      const after = await provider.inspectAvailability();

      expect(before).toMatchObject({
        status: "unavailable",
        code: "unsupported_version",
      });
      expect(after.status).toBe("available");
    },
  );
});

describe.skipIf(version === null)(
  `rizin deep analysis provider (${version ?? "unavailable"})`,
  () => {
    probeIt("reports capabilities and analyzes a real target", async () => {
      const binary = await compileProbeTarget();
      const bytes = await readFile(binary);
      const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
      const target = hostExecutableTarget(
        binary,
        createHash("sha256").update(bytes).digest("hex"),
        architecture,
      );
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
      });
      const availability = await provider.inspectAvailability();
      expect(availability.status).toBe("available");
      const supported = await provider.inspectTargetSupport(target);
      expect(supported.status).toBe("supported");
      const client = provider.createClient(target);
      try {
        const procedures = await client.execute("list_procedures", {});
        expect(procedures.ok).toBe(true);
        if (!procedures.ok) return;
        expect(Array.isArray(procedures.value.result)).toBe(true);
        const first = (
          procedures.value.result as Array<{ address?: string }>
        )[0];
        expect(first?.address).toBeDefined();
        const bytesResult = await client.execute("read_bytes", {
          address: first?.address ?? "0x0",
          length: 8,
        });
        expect(bytesResult.ok).toBe(true);
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });

    probeIt(
      "accepts nested member names that collide with an existing type name",
      async () => {
        const binary = await compileProbeTarget();
        const bytes = await readFile(binary);
        const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
        const target = hostExecutableTarget(
          binary,
          createHash("sha256").update(bytes).digest("hex"),
          architecture,
        );
        const provider = new RizinAnalysisProvider({
          ...process.env,
          REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
        });
        const client = provider.createClient(target);
        try {
          const defined = await client.execute("define_native_data_types", {
            declarations: "struct Packet { int orig; };",
          });
          expect(defined.ok).toBe(true);
          const envelope = await client.execute("define_native_data_types", {
            declarations:
              "struct Envelope {\n    struct { int tag; } Packet;\n};",
          });
          expect(envelope.ok).toBe(true);
          const inspected = await client.execute("inspect_native_data_type", {
            type: "Envelope",
          });
          expect(inspected.ok).toBe(true);
        } finally {
          const closed = await client.close();
          expect(closed.ok).toBe(true);
        }
      },
    );

    probeIt(
      "defines bare and function-pointer typedefs as caller-defined types",
      async () => {
        const binary = await compileProbeTarget();
        const bytes = await readFile(binary);
        const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
        const target = hostExecutableTarget(
          binary,
          createHash("sha256").update(bytes).digest("hex"),
          architecture,
        );
        const provider = new RizinAnalysisProvider({
          ...process.env,
          REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
        });
        const client = provider.createClient(target);
        try {
          const defined = await client.execute("define_native_data_types", {
            declarations:
              "typedef int Counter; typedef int (*Callback)(int); typedef int (* const ConstCallback)(int value); struct Packet { int tag; };",
          });
          expect(defined.ok).toBe(true);
          if (!defined.ok) return;
          expect(
            (defined.value.result as { types: Array<{ name: string }> }).types
              .map(({ name }) => name)
              .sort(),
          ).toEqual(["Callback", "ConstCallback", "Counter", "Packet"]);
          for (const type of ["Counter", "Callback", "ConstCallback"]) {
            const inspected = await client.execute("inspect_native_data_type", {
              type,
            });
            expect(inspected.ok).toBe(true);
            if (!inspected.ok) return;
            expect(inspected.value.result).toMatchObject({
              source: "caller-defined",
              kind: "typedef",
            });
          }
        } finally {
          const closed = await client.close();
          expect(closed.ok).toBe(true);
        }
      },
    );

    probeIt(
      "refuses declarations nesting above the parser depth bound",
      async () => {
        const binary = await compileProbeTarget();
        const bytes = await readFile(binary);
        const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
        const target = hostExecutableTarget(
          binary,
          createHash("sha256").update(bytes).digest("hex"),
          architecture,
        );
        const provider = new RizinAnalysisProvider({
          ...process.env,
          REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
        });
        const client = provider.createClient(target);
        try {
          const deep = await client.execute("define_native_data_types", {
            declarations:
              "typedef int (*f1)(int (*f2)(int (*f3)(int (*f4)(int (*f5)(int (*f6)(int (*f7)(int (*f8)(int (*f9)(void))))))))));",
          });
          expect(deep.ok).toBe(false);
          if (deep.ok) return;
          expect(deep.error.message).toContain("parenthesis_max_depth");
        } finally {
          const closed = await client.close();
          expect(closed.ok).toBe(true);
        }
      },
    );

    probeIt(
      "reports real call targets, instruction flow, procedure references and dossier facets",
      async () => {
        const binary = await compileProbeTarget();
        const bytes = await readFile(binary);
        const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
        const target = hostExecutableTarget(
          binary,
          createHash("sha256").update(bytes).digest("hex"),
          architecture,
        );
        const provider = new RizinAnalysisProvider({
          ...process.env,
          REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
        });
        const client = provider.createClient(target);
        try {
          const procedures = await client.execute("list_procedures", {});
          expect(procedures.ok).toBe(true);
          if (!procedures.ok) return;
          const rows = procedures.value.result as Array<{
            address: string;
            value: string;
          }>;
          let procedureWithCallees: string | undefined;
          for (const row of rows) {
            const callees = await client.execute("procedure_callees", {
              procedure: row.address,
            });
            if (callees.ok && (callees.value.result as unknown[]).length > 0) {
              procedureWithCallees = row.address;
              break;
            }
          }
          expect(procedureWithCallees).toBeDefined();
          if (procedureWithCallees === undefined) return;
          const references = await client.execute("procedure_references", {
            procedure: procedureWithCallees,
            direction: "outgoing",
          });
          expect(references.ok).toBe(true);
          if (!references.ok) return;
          const selected = references.value.result as unknown as {
            references: ReadonlyArray<{
              source_address: string;
              kind: { call?: boolean };
            }>;
          };
          expect(selected).toBeDefined();
          const callEdge = selected.references.find((edge) => edge.kind.call);
          expect(callEdge).toBeDefined();
          if (callEdge === undefined) return;

          const targets = await client.execute("resolve_native_call_targets", {
            address: callEdge.source_address,
          });
          expect(targets.ok).toBe(true);
          if (!targets.ok) return;
          expect(
            targets.value.result as {
              status: string;
              targets: unknown[];
            },
          ).toMatchObject({
            status: expect.stringMatching(
              /direct|resolved-indirect|ambiguous/u,
            ),
            targets: expect.arrayContaining([expect.anything()]),
          });

          const dossier = await client.execute("analyze_function", {
            procedure: procedureWithCallees,
          });
          expect(dossier.ok).toBe(true);
          if (!dossier.ok) return;
          expect(
            dossier.value.result as {
              basic_blocks: unknown[];
              outgoing_references: unknown[];
              facet_availability: {
                cfg: { available: boolean };
                pseudocode: { available: boolean };
              };
            },
          ).toMatchObject({
            basic_blocks: expect.arrayContaining([expect.anything()]),
            outgoing_references: expect.arrayContaining([expect.anything()]),
            facet_availability: {
              cfg: { available: true },
              pseudocode: { available: true },
            },
          });

          const instruction = await client.execute(
            "inspect_native_instruction",
            { address: callEdge.source_address },
          );
          expect(instruction.ok).toBe(true);
          if (!instruction.ok) return;
          expect(
            instruction.value.result as {
              mnemonic: string | null;
              flow: { kind: string };
              references: unknown[];
            },
          ).toMatchObject({
            mnemonic: expect.any(String),
            flow: { kind: expect.not.stringMatching(/unavailable/u) },
            references: expect.arrayContaining([expect.anything()]),
          });

          const named = await client.execute("inspect_native_instruction", {
            address: (await analyzedProcedure(client)).address,
          });
          expect(named.ok).toBe(true);
          if (!named.ok) return;
          const operands = (
            named.value.result as {
              operands: Array<{
                index: number;
                raw: string;
                provider_type: number;
                components: Array<{
                  kind: string;
                  text: string;
                  value: string | null;
                  bit_width: number | null;
                }>;
                memory_addressing: string;
              }>;
            }
          ).operands;
          expect(operands.length).toBeGreaterThan(0);
          expect(
            operands.some(
              (operand) =>
                operand.raw.length > 0 && operand.components.length > 0,
            ),
          ).toBe(true);
          expect(
            operands.every(
              (operand) => operand.memory_addressing === "unavailable",
            ),
          ).toBe(true);
        } finally {
          const closed = await client.close();
          expect(closed.ok).toBe(true);
        }
      },
    );

    probeIt(
      "resolves analyzed names, lists flags and imports, and classifies import stubs",
      async () => {
        const binary = await compileProbeTarget();
        const bytes = await readFile(binary);
        const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
        const target = hostExecutableTarget(
          binary,
          createHash("sha256").update(bytes).digest("hex"),
          architecture,
        );
        const provider = new RizinAnalysisProvider({
          ...process.env,
          REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
        });
        const client = provider.createClient(target);
        try {
          const names = await client.execute("list_names", {});
          expect(names.ok).toBe(true);
          if (!names.ok) return;
          const rows = names.value.result as Array<{
            address: string;
            value: string;
            symbol?: { external: boolean; source: string; type: string };
          }>;
          const main = rows.find((row) => row.value === "main");
          expect(main?.symbol).toMatchObject({
            source: "analysis",
            type: "FUNC",
          });
          expect(
            rows.some(
              (row) =>
                row.symbol?.external === true &&
                row.symbol.source === "imported" &&
                row.value.startsWith("sym.imp."),
            ),
          ).toBe(true);
          expect(rows.map((row) => row.value)).not.toContain("sp");
          expect(rows.map((row) => row.value)).not.toContain("x0");

          const bytesAtMain = await client.execute("read_bytes", {
            address: "main",
            length: 4,
          });
          expect(bytesAtMain.ok).toBe(true);

          const filtered = await client.execute("list_names", {
            address: "main",
          });
          expect(filtered.ok).toBe(true);
          if (!filtered.ok) return;
          const filteredRows = filtered.value.result as Array<{
            address: string;
          }>;
          expect(filteredRows.length).toBeGreaterThan(0);
          expect(
            filteredRows.every((row) => row.address === main?.address),
          ).toBe(true);

          const procedures = await client.execute("list_procedures", {});
          expect(procedures.ok).toBe(true);
          if (!procedures.ok) return;
          const procedureRows = procedures.value.result as Array<{
            address: string;
            value: string;
            procedure?: {
              external: boolean;
              thunk: boolean;
              thunk_target: string | null;
            };
          }>;
          if (process.platform !== "win32") {
            const stub = procedureRows.find((row) =>
              row.value.startsWith("sym.imp."),
            );
            expect(stub?.procedure).toMatchObject({
              external: true,
              thunk: true,
              thunk_target: null,
            });
          }
          const regular = procedureRows.find(
            (row) => !row.value.startsWith("sym.imp."),
          );
          expect(regular?.procedure).toMatchObject({
            external: false,
            thunk: false,
            thunk_target: null,
          });
        } finally {
          const closed = await client.close();
          expect(closed.ok).toBe(true);
        }
      },
    );

    probeIt(
      "searches instructions by operand text and procedure scope",
      async () => {
        const binary = await compileProbeTarget();
        const bytes = await readFile(binary);
        const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
        const target = hostExecutableTarget(
          binary,
          createHash("sha256").update(bytes).digest("hex"),
          architecture,
        );
        const provider = new RizinAnalysisProvider({
          ...process.env,
          REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
        });
        const client = provider.createClient(target);
        try {
          const operand = await client.execute("search_instructions", {
            operand: "sp",
            limit: 10,
          });
          expect(operand.ok).toBe(true);
          if (!operand.ok) return;
          const operandResult = operand.value.result as {
            matches: Array<{
              procedure: { name: string } | null;
              operands: string[];
              matched_operand: number | null;
            }>;
            searched: { scope: string };
          };
          expect(operandResult.matches.length).toBeGreaterThan(0);
          expect(
            operandResult.matches.every(
              (match) =>
                match.matched_operand !== null &&
                (match.operands[match.matched_operand] ?? "").includes("sp"),
            ),
          ).toBe(true);
          expect(
            operandResult.matches.some((match) => match.procedure !== null),
          ).toBe(true);

          const scoped = await client.execute("search_instructions", {
            procedure: (await analyzedProcedure(client)).name,
            operand: "sp",
            limit: 10,
          });
          expect(scoped.ok).toBe(true);
          if (!scoped.ok) return;
          const scopedResult = scoped.value.result as {
            matches: Array<{ procedure: { name: string } | null }>;
            searched: { scope: string; ranges: unknown[] };
          };
          expect(scopedResult.searched.scope).toBe("procedure");
          expect(scopedResult.searched.ranges.length).toBeGreaterThan(0);
          expect(scopedResult.matches.length).toBeGreaterThan(0);
          const procedureNames = new Set(
            scopedResult.matches.map((match) => match.procedure?.name),
          );
          expect(procedureNames.size).toBe(1);
          expect(
            scopedResult.matches.every((match) => match.procedure !== null),
          ).toBe(true);

          const scalar = await client.execute("search_instructions", {
            scalar: "0x30",
          });
          expect(scalar.ok).toBe(false);
          if (scalar.ok) return;
          expect(scalar.error.userMessage).toContain(
            "does not support scalar matching",
          );
        } finally {
          const closed = await client.close();
          expect(closed.ok).toBe(true);
        }
      },
    );

    probeIt(
      "returns a pseudo-code representation for an analyzed procedure",
      async () => {
        const binary = await compileProbeTarget();
        const bytes = await readFile(binary);
        const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
        const target = hostExecutableTarget(
          binary,
          createHash("sha256").update(bytes).digest("hex"),
          architecture,
        );
        const provider = new RizinAnalysisProvider({
          ...process.env,
          REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
        });
        const client = provider.createClient(target);
        try {
          const pseudo = await client.execute("procedure_pseudo_code", {
            procedure: (await analyzedProcedure(client)).name,
          });
          expect(pseudo.ok).toBe(true);
          if (!pseudo.ok) return;
          expect(pseudo.value.result as string).not.toBe("");
          const representation = pseudo.value.pseudocodeRepresentation;
          if (representation?.language === "rzil") {
            expect(representation).toEqual({
              language: "rzil",
              representation: "rzil-lifted-ir",
            });
            expect(pseudo.value.result as string).toMatch(/\(set /u);
            expect(pseudo.value.limitations.join(" ")).toContain(
              "RzIL lifted intermediate representation",
            );
          } else {
            expect(representation).toEqual({
              language: "c",
              representation: "decompiled-pseudocode",
            });
          }
        } finally {
          const closed = await client.close();
          expect(closed.ok).toBe(true);
        }
      },
    );

    it(
      "returns a pseudo-code representation for a procedure of a distributed host executable",
      async () => {
        const path = await createSmallRizinTarget();
        const bytes = await readFile(path);
        const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
        const target = hostExecutableTarget(
          path,
          createHash("sha256").update(bytes).digest("hex"),
          architecture,
        );
        const provider = new RizinAnalysisProvider({
          ...process.env,
          REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
        });
        const client = provider.createClient(target);
        try {
          const procedures = await client.execute("list_procedures", {});
          expect(procedures.ok).toBe(true);
          if (!procedures.ok) return;
          const rows = procedures.value.result as Array<{
            address: string;
            value: string;
            procedure?: { external?: boolean; thunk?: boolean };
          }>;
          const analyzed = rows.filter(
            (row) =>
              row.procedure?.external !== true &&
              row.procedure?.thunk !== true,
          );
          const preferred = analyzed.filter((row) =>
            /(?:^|[._])main$/u.test(row.value),
          );
          const candidates = [...preferred, ...analyzed]
            .slice(0, 8)
            .map((row) => row.address);
          expect(candidates.length).toBeGreaterThan(0);

          let represented:
            | {
                result: string;
                representation: { language?: string };
                limitations: ReadonlyArray<string>;
              }
            | undefined;
          for (const procedure of candidates) {
            const pseudo = await client.execute("procedure_pseudo_code", {
              procedure,
            });
            if (
              pseudo.ok &&
              typeof pseudo.value.result === "string" &&
              pseudo.value.result !== "" &&
              pseudo.value.pseudocodeRepresentation !== undefined
            ) {
              represented = {
                result: pseudo.value.result,
                representation: pseudo.value.pseudocodeRepresentation,
                limitations: pseudo.value.limitations,
              };
              break;
            }
          }
          expect(represented).toBeDefined();
          if (represented === undefined) return;
          if (represented.representation?.language === "rzil") {
            expect(represented.representation).toEqual({
              language: "rzil",
              representation: "rzil-lifted-ir",
            });
            expect(represented.result).toMatch(/\(set /u);
            expect(represented.limitations.join(" ")).toContain(
              "RzIL lifted intermediate representation",
            );
          } else {
            expect(represented.representation).toEqual({
              language: "c",
              representation: "decompiled-pseudocode",
            });
          }
        } finally {
          const closed = await client.close();
          expect(closed.ok).toBe(true);
        }
      },
    );

    it("analyzes a raw x86_64 binary at the declared base and entry", async () => {
      const directory = await createTestTempDirectory("rea-rizin-raw-");
      const binary = join(directory, "raw.bin");
      const bytes = Buffer.from("e80b000000c390909090909090909090c3", "hex");
      await writeFile(binary, bytes);
      const target = rawTarget(
        binary,
        createHash("sha256").update(bytes).digest("hex"),
        "x86_64",
      );
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
      });
      expect(provider.inspectTargetSupport(target).status).toBe("supported");
      const client = provider.createClient(target);
      try {
        const procedures = await client.execute("list_procedures", {});
        expect(procedures.ok).toBe(true);
        if (!procedures.ok) return;
        expect(procedures.value.result as Array<{ address: string }>).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ address: "0x1000" }),
          ]),
        );
        const references = await client.execute("procedure_references", {
          procedure: "0x1000",
          direction: "outgoing",
        });
        expect(references.ok).toBe(true);
        if (!references.ok) return;
        const selected = references.value.result as unknown as {
          references: ReadonlyArray<{
            source_address: string;
            kind: { call?: boolean };
          }>;
        };
        const callEdge = selected.references.find((edge) => edge.kind.call);
        expect(callEdge).toBeDefined();
        if (callEdge === undefined) return;
        const targets = await client.execute("resolve_native_call_targets", {
          address: callEdge.source_address,
        });
        expect(targets.ok).toBe(true);
        if (!targets.ok) return;
        expect(targets.value.result).toMatchObject({
          status: "direct",
          targets: [expect.objectContaining({ address: "0x1010" })],
        });
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });

    it("analyzes a raw arm64 binary at the declared base and entry", async () => {
      const directory = await createTestTempDirectory("rea-rizin-raw-arm-");
      const binary = join(directory, "raw.bin");
      const bytes = Buffer.from("c0035fd6", "hex");
      await writeFile(binary, bytes);
      const target = rawTarget(
        binary,
        createHash("sha256").update(bytes).digest("hex"),
        "arm64",
      );
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: process.env.REA_RIZIN_COMMAND ?? "rizin",
      });
      expect(provider.inspectTargetSupport(target).status).toBe("supported");
      const client = provider.createClient(target);
      try {
        const procedures = await client.execute("list_procedures", {});
        expect(procedures.ok).toBe(true);
        if (!procedures.ok) return;
        expect(procedures.value.result).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ address: "0x1000" }),
          ]),
        );
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });
  },
);
