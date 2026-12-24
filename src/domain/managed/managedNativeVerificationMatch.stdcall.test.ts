import { createHash } from "node:crypto";

import { expect, it } from "vitest";

import { peExportImage } from "../../../tests/fixtures/binaryDiagnostics/nativeExports.js";
import { MANAGED_NATIVE_VERIFICATION_EXAMPLE } from "../../contracts/managed/managedWorkflowExamples.js";
import { createEvidence } from "../evidence.js";
import { functionDossierSchema } from "../native/functionDossier.js";
import { parseNativeExports } from "../native/nativeExportParser.js";
import { verifyManagedNativeVerificationSource } from "./managedNativeVerification.js";
import { readManagedNativeVerificationSource } from "./managedNativeVerificationSource.js";
import type { ManagedNativeBoundaryInspection } from "./managedArtifact.js";

interface PeExportOptions {
  readonly bits?: 32 | 64;
  readonly file?: string;
}

type PinvokeImport = ManagedNativeBoundaryInspection["pinvoke_imports"][number];

const peExports = (
  names: readonly string[],
  { bits = 32, file = "nativehelper.dll" }: PeExportOptions = {},
) => {
  const bytes = peExportImage({
    bits,
    functions: names.map((_, index) => ({ rva: 0x2000 + index * 16 })),
    names: names.map((name, index) => ({ name, index })),
  });
  const path = `/examples/${file}`;
  const sha256 = createHash("sha256").update(file).digest("hex");
  return createEvidence(
    { path, sha256, format: "pe" },
    { id: "native-test", name: "Native test provider", version: "1" },
    {
      operation: "inspect_native_exports",
      parameters: {},
      rawResult: null,
      result: parseNativeExports(bytes, { path, sha256, bytes: bytes.length }),
    },
  );
};

const verify = (
  declaration: Partial<PinvokeImport>,
  ...observations: readonly ReturnType<typeof peExports>[]
) => {
  const read = readManagedNativeVerificationSource({
    managed_boundaries: MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries,
    native_observations: observations,
  });
  if (!read.ok) throw read.error;
  const { managed } = read.value;
  const result = verifyManagedNativeVerificationSource({
    ...read.value,
    managed: {
      ...managed,
      pinvoke_imports: [
        {
          ...managed.pinvoke_imports[0]!,
          import_name: "Foo",
          import_scope_name: "nativehelper.dll",
          no_mangle: false,
          char_set: "not-specified",
          call_convention: "winapi",
          ...declaration,
        },
      ],
    },
  });
  return result.pinvoke_imports[0]!;
};

const names = (result: ReturnType<typeof verify>) =>
  result.candidates.map(({ name }) => name);

it.each([
  { call_convention: "stdcall", exported: "_Foo@8" },
  { call_convention: "winapi", exported: "_Foo@8" },
  { call_convention: "winapi", exported: "_Foo@0" },
  { call_convention: "winapi", exported: "_FooA@12" },
  { call_convention: "stdcall", exported: "_FooW@8", char_set: "unicode" },
  { call_convention: "winapi", exported: "_FooW@8", char_set: "auto" },
  { call_convention: "winapi", exported: "_Foo@8", char_set: "unicode" },
] as const)(
  "infers $exported for a $call_convention import from an x86 PE",
  ({ exported, ...declaration }) => {
    const result = verify(declaration, peExports([exported]));
    expect(result).toMatchObject({
      status: "inferred",
      basis: "decorated-name-candidate",
      confidence: "inferred",
      matched_native: { name: exported },
    });
    expect(names(result)).toEqual([exported]);
    expect(result.limitations).toHaveLength(1);
  },
);

it.each([
  { reason: "cdecl", declaration: { call_convention: "cdecl" } },
  { reason: "exact spelling", declaration: { no_mangle: true } },
  { reason: "the other charset", exported: "_FooW@8" },
  { reason: "a missing underscore", exported: "Foo@8" },
  { reason: "a missing size", exported: "_Foo@" },
  { reason: "a non-decimal size", exported: "_Foo@8a" },
  { reason: "a different case", exported: "_foo@8" },
  { reason: "a longer name", exported: "_FooBar@8" },
  { reason: "an x86_64 image", bits: 64 },
] as const)("does not infer a stdcall export across $reason", (control) => {
  const result = verify(
    "declaration" in control ? control.declaration : {},
    peExports(
      ["exported" in control ? control.exported : "_Foo@8"],
      "bits" in control ? { bits: control.bits } : {},
    ),
  );
  expect(result).toMatchObject({
    status: "unresolved",
    basis: "no-native-candidate",
    candidates: [],
  });
});

it.each([
  { architecture: "x86", status: "inferred" },
  { architecture: "x86_64", status: "unresolved" },
  { architecture: undefined, status: "unresolved" },
] as const)(
  "reads the $architecture function Evidence subject before inferring",
  ({ architecture, status }) => {
    const result = verify(
      {},
      createEvidence(
        {
          path: "/examples/nativehelper.dll",
          sha256: "9".repeat(64),
          format: "pe",
          ...(architecture === undefined ? {} : { architecture }),
        },
        { id: "native-test", name: "Native test provider", version: "1" },
        {
          operation: "analyze_function",
          parameters: {},
          rawResult: null,
          result: functionDossierSchema.parse({
            procedure: {
              address: "0x10002000",
              name: "_Foo@8",
              classification: {
                external: false,
                thunk: false,
                thunk_target: null,
                provenance: "native-test",
              },
              body: { available: false, reason: "Synthetic fixture" },
              signature: null,
              locals: [],
            },
            pseudocode: "",
            assembly: [],
            comments: [],
            callers: [],
            callees: [],
            incoming_references: [],
            outgoing_references: [],
            referenced_strings: [],
            referenced_names: [],
            basic_blocks: [],
            native_api: null,
            native_value_flow: null,
            limitations: [],
          }),
        },
      ),
    );
    expect(result.status).toBe(status);
    expect(names(result)).toEqual(status === "inferred" ? ["_Foo@8"] : []);
  },
);

it("reports that several decorated exports match without choosing by size", () => {
  const result = verify({}, peExports(["_Foo@4", "_Foo@8"]));
  expect(result).toMatchObject({
    status: "inferred",
    matched_native: { name: "_Foo@4" },
  });
  expect(names(result)).toEqual(["_Foo@4", "_Foo@8"]);
  expect(result.limitations).toContain(
    "Several decorated names match this import; matched_native is the first one observed, not a choice based on the declared signature.",
  );
});

it("does not count another module's decorated export as ambiguity", () => {
  const result = verify(
    {},
    peExports(["_Foo@4"], { file: "other.dll" }),
    peExports(["_Foo@8"]),
  );
  expect(result).toMatchObject({
    status: "inferred",
    matched_native: { name: "_Foo@8" },
  });
  expect(names(result)).toEqual(["_Foo@4", "_Foo@8"]);
  expect(result.limitations).toHaveLength(1);
});

it("prefers an exact export over a decorated one", () => {
  const result = verify({}, peExports(["_Foo@8", "Foo"]));
  expect(result).toMatchObject({
    status: "verified",
    matched_native: { name: "Foo" },
  });
  expect(names(result)).toEqual(["_Foo@8", "Foo"]);
});
