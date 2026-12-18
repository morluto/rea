import { expect, it } from "vitest";
import {
  externalJvmExhaustionRecovery,
  jvmExhaustionArea,
} from "./RuntimeExhaustion.js";

it.each([
  "unable to create new native thread",
  "unable to create native thread",
])("recognizes JVM thread exhaustion from %s", (detail) => {
  expect(jvmExhaustionArea(`java.lang.OutOfMemoryError: ${detail}`)).toBe(
    "native-thread",
  );
});

it("recommends increasing the heap for a JVM GC overhead report", () => {
  const recovery = externalJvmExhaustionRecovery("gc-overhead", {
    program: "Fixture's",
    role: "engine",
    raise: (option) => `Raise the ${option}`,
    settings: "the fixture's JVM memory settings",
    threads: "Reduce concurrent fixture work",
    smaller: "select a smaller input",
  });
  expect(recovery).toMatch(/raise[^.]*-Xmx/iu);
});
