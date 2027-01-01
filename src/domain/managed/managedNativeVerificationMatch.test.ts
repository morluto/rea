import { expect, it } from "vitest";

import { MANAGED_NATIVE_VERIFICATION_EXAMPLE } from "../../contracts/managed/managedWorkflowExamples.js";
import {
  collectNativeSymbols,
  verifyPinvoke,
} from "./managedNativeVerificationMatch.js";
import { readManagedNativeVerificationSource } from "./managedNativeVerificationSource.js";

const read = readManagedNativeVerificationSource(
  MANAGED_NATIVE_VERIFICATION_EXAMPLE,
);
if (!read.ok) throw read.error;
const source = read.value;
const observation = source.nativeObservations[0]!;
const first = observation.symbols[0]!;
const item = source.managed.pinvoke_imports[0]!;

it("bounds native symbol-name reads across unrelated P/Invoke declarations", () => {
  let nameReads = 0;
  const symbols = Array.from({ length: 512 }, (_, index) => ({
    ...first,
    get name() {
      nameReads += 1;
      return `_unrelated_${String(index)}`;
    },
  }));
  const native = collectNativeSymbols([{ ...observation, symbols }]);
  const count = 129;
  const results = Array.from({ length: count }, (_, index) =>
    verifyPinvoke({
      item: { ...item, import_name: `wanted_${String(index)}` },
      managedEvidenceId: source.managedEvidence.evidence_id,
      native,
    }),
  );
  expect(
    results.every(
      (result) =>
        result.status === "unresolved" && result.candidates.length === 0,
    ),
  ).toBe(true);
  expect(nameReads).toBeLessThanOrEqual(symbols.length + count);
});

it("keeps candidate observation order, repeated rows and exact-name priority", () => {
  const symbol = (name: string, address: string) => ({
    ...first,
    name,
    address,
    source: "native-export" as const,
    module_name: "native.dll",
    module_path: "/x/native.dll",
  });
  const decorated = symbol("_open_native@0", "0x1010");
  const symbols = [
    decorated,
    symbol("open_nativeW", "0x1020"),
    symbol("open_native", "0x1030"),
    decorated,
    symbol("OPEN_NATIVE", "0x1040"),
  ];
  const result = verifyPinvoke({
    item: {
      ...item,
      import_name: "open_native",
      import_scope_name: "native.dll",
      no_mangle: false,
      char_set: "unicode",
      call_convention: "stdcall",
    },
    managedEvidenceId: source.managedEvidence.evidence_id,
    native: collectNativeSymbols([{ ...observation, platform: "pe", symbols }]),
  });
  expect(result.candidates.map((candidate) => candidate.address)).toEqual([
    "0x1010",
    "0x1020",
    "0x1030",
    "0x1010",
  ]);
  expect(result).toMatchObject({
    status: "verified",
    matched_native: { address: "0x1030" },
  });
});
