import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toolContract } from "../dist/contracts/toolContracts.js";
import { parseEvidence } from "../dist/domain/evidence.js";
import { parseBinaryTarget } from "../dist/application/BinaryTargetResolver.js";
import { requireWindowsNativeAuthority } from "../dist/windows/WindowsNativeLoader.js";
import { windowsP0Capabilities } from "../dist/ghidra/GhidraProviderCapabilities.js";
import {
  completeEvidenceClient,
  completeEvidenceToolInput,
} from "./lib/complete-evidence.mjs";
import {
  requireMcpOperationResult,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import { createPackageVerifierCommands } from "./lib/verify-package-commands.mjs";
import { inspectVerifierGhidraFromEnvironment } from "./lib/ghidra-installation-inspection.mjs";
import { windowsGhidraFixtureOptions } from "./lib/ghidra-windows-fixture-options.mjs";
import { matchesSymbol } from "./verify-real-ghidra-assertions.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
const native = requireWindowsNativeAuthority();
const token = native.call("process_caller_token", []);
assert.equal(token.administrator, false);
assert.equal(token.elevated, false);
assert.equal(
  windowsP0Capabilities().some(
    ({ available, effects }) => available && effects.mutatesArtifact,
  ),
  false,
);

const installation = await inspectVerifierGhidraFromEnvironment(
  process.env,
  process.env.GHIDRA_INSTALL_DIR,
);
assert.equal(installation.status, "available", JSON.stringify(installation));
assert.equal(installation.providerVersion, "12.2");

const fixtures = [
  ["rea-ghidra-windows.exe", "pe", "x86_64", true],
  ["x86_64.elf", "elf", "x86_64", true],
  ["arm64.elf", "elf", "arm64", true],
  ["armv7.elf", "elf", "arm", true],
  ["x86_64.macho", "mach-o", "x86_64", true],
  ["arm64.macho", "mach-o", "arm64", true],
  ["mips.elf", "elf", "mips", false],
  ["universal.macho", "mach-o-universal", null, false],
];
const fixture = await VerifierFixture.open({
  prefix: "rea-windows-formats-",
  private: false,
});
const entry = resolve("scripts/rea.mjs");
const hash = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
const assertUnsupported = (error) => {
  assert.equal(error.details?.selection_reason, "target_unsupported");
  assert.ok(
    error.details?.rejections?.some(
      ({ provider_id, code }) =>
        provider_id === "ghidra" && code === "target_format_unsupported",
    ),
  );
};

await withVerifierFixture(fixture, async () => {
  const runtime = join(fixture.path, "provider runtime");
  await mkdir(runtime);
  const env = {
    ...process.env,
    REA_ANALYSIS_PROVIDER: "ghidra",
    REA_LOG_LEVEL: "error",
    GHIDRA_HEADLESS_MAXMEM: "512m",
    TEMP: runtime.replaceAll("\\", "/"),
    TMP: runtime.replaceAll("\\", "/"),
    ComSpec: (
      process.env.ComSpec ?? join(process.env.SystemRoot, "System32", "cmd.exe")
    ).replaceAll("\\", "/"),
  };
  const commands = await createPackageVerifierCommands({
    workspace: { path: fixture.path, close: async () => {} },
  });
  await withVerifierCleanup(async () => {
    const client = completeEvidenceClient(
      new Client({ name: "rea-windows-formats", version: "1" }),
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry, "mcp"],
      env,
      stderr: "pipe",
    });
    const call = async (name, args) => {
      const contract = toolContract(name);
      return client.callTool(
        { name, arguments: await completeEvidenceToolInput(contract, args) },
        { timeout: 360_000 },
      );
    };
    const operation = async (name, args = {}) =>
      requireMcpOperationResult(await call(name, args), name);
    const close = (owner) => async () => {
      try {
        await owner.close();
      } catch (cause) {
        commands.adopt(owner, entry);
        throw cause;
      }
    };
    await withVerifierCleanup(async () => {
      await client.connect(transport);
      for (const [name, format, architecture, supported] of fixtures) {
        const path = resolve("build/fixtures", name);
        const before = await hash(path);
        const parsed = await parseBinaryTarget(path);
        assert.equal(parsed.ok, true, name);
        assert.equal(parsed.value.format, format);
        if (architecture !== null)
          assert.equal(parsed.value.architecture, architecture);

        const cliArgs = [
          entry,
          "list-procedures",
          path,
          "--provider",
          "ghidra",
          "--detail",
          "complete",
          "--json",
        ];
        if (supported) {
          const result = await commands.exec(process.execPath, cliArgs, {
            env,
            timeout: 360_000,
            maxBuffer: 8 * 1024 * 1024,
          });
          const evidence = parseEvidence(JSON.parse(result.stdout));
          assert.equal(evidence.provider.id, "ghidra");
          assert.equal(evidence.subject.identity.sha256, before);
          assert.ok(
            toolContract("list_procedures").outputSchema.parse(evidence)
              .normalized_result.length > 0,
          );
          assert.deepEqual(
            await readdir(runtime),
            [],
            "CLI left provider runtime files",
          );
          await operation("open_binary", { path });
          await operation("binary_overview");
          const procedures = await operation("list_procedures", {
            detail: "complete",
          });
          const isEntry = (item) => matchesSymbol(item.value, "rea_cross_entry");
          const procedure =
            format === "pe"
              ? windowsGhidraFixtureOptions([]).calleeAddress
              : (procedures.find(isEntry) ??
                  (await operation("list_names", { detail: "complete" })).find(
                    isEntry,
                  ))?.address;
          assert.ok(procedure, `${name} did not retain the entry symbol`);
          const pseudocode = await operation("procedure_pseudo_code", {
            detail: "complete",
            procedure,
          });
          assert.match(
            pseudocode,
            format === "pe" ? /\b(?:42|0x2a)\b/iu : /\b_?rea_cross_entry\b/u,
          );
          const session = await operation("binary_session");
          assert.equal(
            session.analysis_provider_binding?.provider?.id,
            "ghidra",
          );
          await operation("close_binary");
        } else {
          const refusal = await commands.runWithStatus(
            process.execPath,
            cliArgs,
            env,
          );
          assert.equal(refusal.status, 1);
          assertUnsupported(JSON.parse(refusal.stdout));
          assertUnsupported(
            requireMcpToolError(
              await call("open_binary", { path, provider_id: "ghidra" }),
            ),
          );
        }
        assert.deepEqual(
          await readdir(runtime),
          [],
          "MCP left provider runtime files",
        );
        assert.equal(await hash(path), before, "analysis changed target bytes");
        console.log(
          JSON.stringify({
            name,
            format,
            architecture,
            supported,
            sha256: before,
          }),
        );
      }
      assert.deepEqual(native.call("process_caller_token", []), token);
    }, [close(client), close(transport)]);
  }, [() => commands.close()]);
});
console.log("PASS Windows x64 Ghidra CLI/MCP with an ordinary-user token");
