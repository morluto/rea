import { expect } from "vitest";

import { processTest } from "../../support/process/processFixture.js";

processTest(
  "Ghidra verifier session assertions fail within the caller's synchronous error boundary",
  async ({ processes }) => {
    const assertionsUrl = new URL(
      "../../../scripts/verify-real-ghidra-assertions.mjs",
      import.meta.url,
    ).href;
    const valuesUrl = new URL(
      "../../../dist/ghidra/GhidraSessionValues.js",
      import.meta.url,
    ).href;
    const policyUrl = new URL(
      "../../../dist/ghidra/GhidraReleasePolicy.js",
      import.meta.url,
    ).href;
    // Authored handshake facts exercise the verifier, not a running provider.
    const source = `
    import assert from "node:assert/strict";
    import { assertSession } from ${JSON.stringify(assertionsUrl)};
    import { GHIDRA_SESSION_CAPABILITIES } from ${JSON.stringify(valuesUrl)};
    import { SUPPORTED_GHIDRA_VERSION } from ${JSON.stringify(policyUrl)};

    const profileDigest = "a".repeat(64);
    const targetSha256 = "b".repeat(64);
    const session = {
      name: "REA Ghidra bridge",
      run_id: "d6fcbb66-e829-4ff6-a535-0035aec63139",
      profile_digest: profileDigest,
      provider: { id: "ghidra", version: SUPPORTED_GHIDRA_VERSION },
      read_only: false,
      analysis_complete: true,
      analysis_timed_out: false,
      capabilities: [...GHIDRA_SESSION_CAPABILITIES],
      target: {
        name: "fixture.bin",
        language_id: "x86:LE:64:default",
        compiler_spec_id: "gcc",
        image_base: "0x401000",
        default_address_space: "ram",
        sha256: targetSha256,
      },
    };

    assert.doesNotThrow(() => assertSession(session, profileDigest, targetSha256));
    assert.throws(
      () => assertSession(
        { ...session, analysis_complete: false }, profileDigest, targetSha256,
      ),
      /Ghidra session commitment drifted/,
    );
    assert.throws(
      () => assertSession(session, profileDigest, "c".repeat(64)),
      /Ghidra session commitment drifted/,
    );
  `;
    const result = await processes.run(process.execPath, [
      "--input-type=module",
      "--eval",
      source,
    ]);
    expect(result.signal, result.stderr).toBeNull();
    expect(result.exitCode, result.stderr).toBe(0);
  },
);

processTest(
  "Ghidra cleanup rejects unreadable paths and accepts only confirmed absence",
  async ({ processes }) => {
    const assertionsUrl = new URL(
      "../../../scripts/verify-real-ghidra-assertions.mjs",
      import.meta.url,
    ).href;
    const source = `
      import assert from "node:assert/strict";
      import { createRequire, syncBuiltinESMExports } from "node:module";
      const fs = createRequire(import.meta.url)("node:fs/promises");
      const { assertCleanup } = await import(${JSON.stringify(assertionsUrl)});
      const root = await fs.mkdtemp((await import("node:os")).tmpdir() + "/rea-ghidra-cleanup-test-");
      try {
        const dangling = root + "/dangling";
        if (process.platform !== "win32") {
          await fs.symlink(root + "/missing-target", dangling);
          await assert.rejects(assertCleanup({ runtime_root: dangling }), /Ghidra cleanup left runtime_root/);
        }
      } finally { await fs.rm(root, { recursive: true, force: true }); }
      let result = "exists";
      fs.lstat = async () => {
        if (result === "exists") return;
        const error = new Error(result);
        error.code = result;
        throw error;
      };
      syncBuiltinESMExports();
      const coordinates = { runtime_root: "/owned-runtime" };
      await assert.rejects(assertCleanup(coordinates), /Ghidra cleanup left runtime_root/);
      result = "ENOENT";
      await assertCleanup(coordinates);
      result = "EACCES";
      await assert.rejects(assertCleanup(coordinates), { code: "EACCES" });
    `;
    const result = await processes.run(process.execPath, [
      "--input-type=module",
      "--eval",
      source,
    ]);
    expect(result.signal, result.stderr).toBeNull();
    expect(result.exitCode, result.stderr).toBe(0);
  },
);

processTest(
  "Ghidra instruction-search assertions reject broken signed comparison, ignored masks, and empty-scope misses",
  async ({ processes }) => {
    const assertionsUrl = new URL(
      "../../../scripts/verify-real-ghidra-assertions.mjs",
      import.meta.url,
    ).href;
    const source = `
      import assert from "node:assert/strict";
      import {
        assertProcedureInstructionSearchNoMatch,
        assertProcedureMaskedScalarSearch,
        assertProcedureScalarSearch,
      } from ${JSON.stringify(assertionsUrl)};

      const procedure = "0x1000005f0";
      const page = (matches, overrides = {}) => ({
        matches,
        searched: {
          scope: "procedure",
          ranges: [{ start: procedure, end: "0x100000740" }],
          skipped: [],
          instructions: 42,
          first: procedure,
          last: "0x100000740",
        },
        budget: {
          setting: "ghidra.instruction_search_max_instructions",
          max_instructions: 1000000,
        },
        truncated: false,
        complete: true,
        next_cursor: null,
        ...overrides,
      });
      const match = (address, matched_scalar) => ({
        address,
        procedure: { address: procedure, name: "rea_ghidra_inventory_switch" },
        mnemonic: "mov",
        operands: ["w9", "#0x55"],
        bytes: "a90a8052",
        matched_operand: 1,
        matched_scalar,
      });

      assert.doesNotThrow(() =>
        assertProcedureScalarSearch(
          page([match("0x1000006d4", { unsigned: "0x55", signed: "85", bit_width: 64 })]),
          { procedureAddress: procedure, expectedUnsigned: "0x55", expectedSigned: "85", label: "positive scalar" },
        ),
      );
      assert.doesNotThrow(() =>
        assertProcedureScalarSearch(
          page([match("0x10000068c", { unsigned: "0xfffffffc", signed: "-4", bit_width: 32 })]),
          { procedureAddress: procedure, expectedSigned: "-4", requireSignedOnly: true, label: "signed scalar" },
        ),
      );
      // A 64-bit signed scalar matches unsigned too, so it must not satisfy requireSignedOnly.
      assert.throws(
        () =>
          assertProcedureScalarSearch(
            page([match("0x10000068c", { unsigned: "0xfffffffffffffffc", signed: "-4", bit_width: 64 })]),
            { procedureAddress: procedure, expectedSigned: "-4", requireSignedOnly: true, label: "signed scalar" },
          ),
        /Ghidra signed scalar instruction search drifted/,
      );
      assert.doesNotThrow(() =>
        assertProcedureMaskedScalarSearch(
          page([match("0x1000006d4", { unsigned: "0x55", signed: "85", bit_width: 64 })]),
          {
            procedureAddress: procedure,
            mask: "0xfffffff0",
            expectedMasked: "0x100000050",
            expectedUnsigned: "0x55",
            expectedAddress: "0x1000006d4",
          },
        ),
      );
      assert.throws(
        () =>
          assertProcedureMaskedScalarSearch(
            page([match("0x1000006ec", { unsigned: "0x20", signed: "32", bit_width: 32 })]),
            {
              procedureAddress: procedure,
              mask: "0xfffffff0",
              expectedMasked: "0x100000050",
              expectedUnsigned: "0x55",
              expectedAddress: "0x1000006d4",
            },
          ),
        /Ghidra masked scalar instruction search drifted/,
      );
      assert.doesNotThrow(() =>
        assertProcedureInstructionSearchNoMatch(page([]), "absent scalar"),
      );
      assert.throws(
        () =>
          assertProcedureInstructionSearchNoMatch(
            page([match("0x1000006d4", { unsigned: "0x55", signed: "85", bit_width: 64 })]),
            "absent scalar",
          ),
        /Ghidra absent scalar instruction search control drifted/,
      );
      assert.throws(
        () =>
          assertProcedureInstructionSearchNoMatch(
            page([], {
              searched: {
                scope: "procedure",
                ranges: [],
                skipped: [],
                instructions: 0,
                first: null,
                last: null,
              },
            }),
            "absent scalar",
          ),
        /Ghidra absent scalar instruction search control drifted/,
      );
    `;
    const result = await processes.run(process.execPath, [
      "--input-type=module",
      "--eval",
      source,
    ]);
    expect(result.signal, result.stderr).toBeNull();
    expect(result.exitCode, result.stderr).toBe(0);
  },
);
