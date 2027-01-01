import { expect, it } from "vitest";

import {
  capturedProviderOutput,
  providerResultDiagnostics,
} from "./capturedProviderOutput.js";
import { supervisedOutput } from "./ProviderProcessOutput.fixture.js";

it("keeps the retained text beside the bytes the process wrote", () => {
  const { producer, supervisor } = supervisedOutput({ maxDiagnosticBytes: 4 });
  producer.stdout.write("head");
  producer.stdout.write("x".repeat(4092));
  expect(capturedProviderOutput(supervisor.snapshot())).toEqual({
    stdout: "head",
    stderr: "",
    stdout_bytes: 4096,
    stderr_bytes: 0,
    exit_code: null,
    signal: null,
    truncated: true,
  });
});

it("narrows a complete process capture to the fields a result declares", () => {
  const { producer, supervisor } = supervisedOutput();
  producer.stdout.write("head");
  producer.emit("exit", 2, null);
  producer.emit("close", 2, null);
  const complete = capturedProviderOutput(supervisor.snapshot());
  expect(complete).toMatchObject({
    stdout_bytes: 4,
    exit_code: 2,
    signal: null,
    truncated: false,
  });
  expect(providerResultDiagnostics(complete)).toStrictEqual({
    stdout: "head",
    stderr: "",
    truncated: false,
  });
});
