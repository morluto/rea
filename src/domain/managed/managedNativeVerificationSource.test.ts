import { unknownTarget } from "../targetIdentity.js";
import { describe, expect, it } from "vitest";

import { MANAGED_NATIVE_VERIFICATION_EXAMPLE } from "../../contracts/managed/managedWorkflowExamples.js";
import { createEvidence, type Evidence } from "../evidence.js";
import { inspectMachoSchema } from "../native/nativeInspection.js";
import { nativeExportsSchema } from "../native/nativeExports.js";
import { verifyManagedNativeVerificationSource } from "./managedNativeVerification.js";
import { readManagedNativeVerificationSource } from "./managedNativeVerificationSource.js";

const PROVIDER = {
  id: "native-test",
  name: "Native test provider",
  version: "1",
} as const;

const peTarget = {
  path: "/examples/nativehelper.dll",
  sha256: "7".repeat(64),
  format: "pe",
  architecture: "x86_64",
} as const;

const elfTarget = {
  path: "/examples/libnativehelper.so",
  sha256: "8".repeat(64),
  format: "elf",
  architecture: "x86_64",
} as const;

const peExports = (overrides: Record<string, unknown> = {}) =>
  nativeExportsSchema.parse({
    artifact: { path: peTarget.path, sha256: peTarget.sha256, bytes: 4096 },
    format: "pe",
    architecture: "x86_64",
    bits: 64,
    image_base: "0x180000000",
    export_directory: {
      rva: 0x1000,
      size: 0x200,
      dll_name: "nativehelper.dll",
      ordinal_base: 1,
      timestamp: 0,
    },
    exports: [
      {
        name: "open_native",
        ordinal: 1,
        rva: 0x2000,
        address: "0x180002000",
        forwarder: null,
      },
      {
        name: null,
        ordinal: 2,
        rva: 0x2100,
        address: "0x180002100",
        forwarder: null,
      },
    ],
    coverage: {
      status: "complete",
      reason: null,
      examined_entries: 2,
      exports: 2,
    },
    issues: [],
    limitations: [],
    ...overrides,
  });

const elfExports = () =>
  nativeExportsSchema.parse({
    artifact: { path: elfTarget.path, sha256: elfTarget.sha256, bytes: 8192 },
    format: "elf",
    architecture: "x86_64",
    bits: 64,
    byte_order: "little",
    exports: [
      {
        name: "open_native",
        name_bytes_base64: null,
        name_utf8_decodable: true,
        value: "0x4000",
        size: "128",
        type: "function",
        binding: "global",
        visibility: "default",
        version: null,
      },
    ],
    coverage: {
      status: "complete",
      reason: null,
      examined_entries: 1,
      exports: 1,
    },
    issues: [],
    limitations: [],
  });

const nativeEvidence = (
  target: {
    path: string;
    sha256: string;
    format: string;
    architecture: string;
  },
  result: unknown,
): Evidence =>
  createEvidence(target as Parameters<typeof createEvidence>[0], PROVIDER, {
    operation: "inspect_native_exports",
    parameters: {},
    result,
    rawResult: null,
    limitations: [],
  });

const readSource = (evidence: Evidence) =>
  readManagedNativeVerificationSource({
    managed_boundaries: MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries,
    native_observations: [evidence],
  });

describe("managed/native verification source", () => {
  it("refuses inspect_macho Evidence without encryption reporting", () => {
    const original = MANAGED_NATIVE_VERIFICATION_EXAMPLE.native_observations[0];
    if (original === undefined)
      throw new Error(
        "Managed verification example is missing native Evidence",
      );
    const { encryption: _omitted, ...withoutEncryption } =
      inspectMachoSchema.parse(original.normalized_result);
    const evidence = createEvidence(
      unknownTarget("not-observed"),
      original.provider,
      {
        operation: "inspect_macho",
        parameters: original.parameters,
        result: withoutEncryption,
        rawResult: null,
        limitations: [],
      },
    );
    const source = readManagedNativeVerificationSource({
      managed_boundaries:
        MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries,
      native_observations: [evidence],
    });
    expect(source).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceIntegrityError" },
    });
  });

  it("accepts inspect_native_exports PE Evidence and skips ordinal-only rows", () => {
    const source = readSource(nativeEvidence(peTarget, peExports()));
    expect(source.ok).toBe(true);
    if (!source.ok) return;
    const native = source.value.nativeObservations[0];
    expect(native?.supported).toBe(true);
    expect(native?.platform).toBe("pe");
    expect(native?.exportCoverage).toEqual({
      exhaustive: true,
      limitations: [],
    });
    expect(native?.symbols.map((s) => [s.name, s.address, s.source])).toEqual([
      ["open_native", "0x180002000", "native-export"],
    ]);
    expect(
      verifyManagedNativeVerificationSource(source.value).pinvoke_imports.map(
        ({ status, basis, matched_native }) => [
          status,
          basis,
          matched_native?.address,
        ],
      ),
    ).toEqual([["verified", "exact-export-name", "0x180002000"]]);
  });

  it("accepts inspect_native_exports ELF Evidence", () => {
    const source = readSource(nativeEvidence(elfTarget, elfExports()));
    expect(source.ok).toBe(true);
    if (!source.ok) return;
    const native = source.value.nativeObservations[0];
    expect(native?.supported).toBe(true);
    expect(native?.platform).toBe("elf");
    expect(native?.symbols.map((s) => [s.name, s.address, s.source])).toEqual([
      ["open_native", "0x4000", "native-export"],
    ]);
  });

  it("reports partial coverage when the export table was not fully read", () => {
    const source = readSource(
      nativeEvidence(
        peTarget,
        peExports({
          coverage: {
            status: "partial",
            reason: "table truncated",
            examined_entries: 1,
            exports: 1,
          },
          exports: [
            {
              name: "open_native",
              ordinal: 1,
              rva: 0x2000,
              address: "0x180002000",
              forwarder: null,
            },
          ],
          limitations: ["Export table truncated at entry 2."],
        }),
      ),
    );
    expect(source.ok).toBe(true);
    if (!source.ok) return;
    const native = source.value.nativeObservations[0];
    expect(native?.exportCoverage).toEqual({
      exhaustive: false,
      limitations: [
        "Export table truncated at entry 2.",
        "Export inventory incomplete: table truncated.",
      ],
    });
  });

  it("rejects inspect_native_exports Evidence whose subject is a different file", () => {
    const source = readSource(
      nativeEvidence({ ...peTarget, sha256: "9".repeat(64) }, peExports()),
    );
    expect(source.ok).toBe(false);
  });

  it("skips ELF exports whose name is not UTF-8 instead of matching a Latin-1 display", () => {
    const source = readSource(
      nativeEvidence(
        elfTarget,
        nativeExportsSchema.parse({
          ...elfExports(),
          exports: [
            {
              name: "open_native",
              name_bytes_base64: null,
              name_utf8_decodable: true,
              value: "0x4000",
              size: "128",
              type: "function",
              binding: "global",
              visibility: "default",
              version: null,
            },
            {
              name: "é_close",
              name_bytes_base64: "6V9jbG9zZQ==",
              name_utf8_decodable: false,
              value: "0x4100",
              size: "64",
              type: "function",
              binding: "global",
              visibility: "default",
              version: null,
            },
          ],
          coverage: {
            status: "complete",
            reason: null,
            examined_entries: 2,
            exports: 2,
          },
        }),
      ),
    );
    expect(source.ok).toBe(true);
    if (!source.ok) return;
    const native = source.value.nativeObservations[0];
    expect(native?.symbols.map((s) => s.name)).toEqual(["open_native"]);
  });

  it("carries unreadable-entry issues into coverage limitations", () => {
    const source = readSource(
      nativeEvidence(
        peTarget,
        peExports({
          coverage: {
            status: "partial",
            reason: "1 of 2 entries unreadable",
            examined_entries: 2,
            exports: 1,
          },
          exports: [
            {
              name: "open_native",
              ordinal: 1,
              rva: 0x2000,
              address: "0x180002000",
              forwarder: null,
            },
          ],
          issues: [
            {
              code: "name_unreadable",
              location: "export entry 1",
              message: "Name RVA points outside the image",
            },
          ],
        }),
      ),
    );
    expect(source.ok).toBe(true);
    if (!source.ok) return;
    const native = source.value.nativeObservations[0];
    expect(native?.exportCoverage).toEqual({
      exhaustive: false,
      limitations: [
        "Export inventory incomplete: 1 of 2 entries unreadable.",
        "Export entry export entry 1: Name RVA points outside the image (name_unreadable).",
      ],
    });
  });

  it("rejects malformed inspect_native_exports payloads instead of guessing", () => {
    const source = readSource(
      nativeEvidence(peTarget, { ...peExports(), exports: [] }),
    );
    expect(source.ok).toBe(false);
  });
});
