import { expect, test, vi } from "vitest";

import { AnalysisInputError } from "./analysisErrorCore.js";

const observation = (index: number) => ({
  kind: "file-snapshot-hash",
  path: `/rules/${String(index)}.yml`,
  sha256: "0".repeat(64),
  bytes: index,
});

test("keeps the first observation per argument, in retention order", () => {
  const failure = new AnalysisInputError("inspect");
  failure.retainArgumentObservation("rules_path/a.yml", observation(1));
  failure.retainArgumentObservation("rules_path/b.yml", observation(2));
  failure.retainArgumentObservation("rules_path/a.yml", observation(3));
  expect(failure.argumentObservations).toEqual([
    { argument: "rules_path/a.yml", observation: observation(1) },
    { argument: "rules_path/b.yml", observation: observation(2) },
  ]);
});

test("retains each argument without scanning the arguments kept before it", () => {
  const failure = new AnalysisInputError("inspect");
  // A large staged rule set keeps one observation per rule file; a scan over
  // earlier records per retention would make this quadratic.
  const some = vi.spyOn(Array.prototype, "some");
  const count = 20_000;
  try {
    for (let index = 0; index < count; index += 1)
      failure.retainArgumentObservation(
        `rules_path/${String(index)}.yml`,
        observation(index),
      );
    failure.retainArgumentObservation("rules_path/0.yml", observation(-1));
    expect(some).not.toHaveBeenCalled();
  } finally {
    some.mockRestore();
  }
  expect(failure.argumentObservations).toHaveLength(count);
  expect(failure.argumentObservations[0]).toEqual({
    argument: "rules_path/0.yml",
    observation: observation(0),
  });
});
