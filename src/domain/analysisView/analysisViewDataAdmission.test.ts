import { expect, it } from "vitest";
import { admitAnalysisViewData } from "./analysisViewDataAdmission.js";

it("reports the first invalid path for cycles, accessors and array overrides", () => {
  const cycle: Record<string, unknown> = {};
  cycle["self"] = cycle;
  const getter = {
    get value(): unknown {
      throw new Error("getter must not run");
    },
  };
  const array = Object.defineProperty([1], 0, { get: () => 1 });
  const cases: readonly [unknown, (string | number)[]][] = [
    [cycle, ["self"]],
    [{ nested: getter }, ["nested", "value"]],
    [{ nested: array }, ["nested", 0]],
    [Object.defineProperty([], "map", { value: () => undefined }), []],
    [Object.create({ inherited: 1 }), []],
  ];
  for (const [value, path] of cases)
    expect(admitAnalysisViewData(value, false)).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: [{ path: ["source", ...path] }],
      },
    });
});

it("admits ordinary bounded data with the same charges for clone and inline", () => {
  const cloneCharges: number[] = [];
  const inlineCharges: number[] = [];
  const value = { items: [1, "text"], flag: true };
  expect(
    admitAnalysisViewData(value, false, (bytes) => {
      cloneCharges.push(bytes);
      return { ok: true as const, value: undefined };
    }).ok,
  ).toBe(true);
  expect(
    admitAnalysisViewData(value, true, (bytes) => {
      inlineCharges.push(bytes);
      return { ok: true as const, value: undefined };
    }).ok,
  ).toBe(true);
  expect(cloneCharges).toEqual([768, 768, 256, 256, 256]);
  expect(inlineCharges).toEqual([
    768,
    32 + "items".length * 14,
    768,
    256,
    256 + 32 + "text".length * 14,
    32 + "flag".length * 14,
    256,
  ]);
});
